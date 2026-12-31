# 02 — The model-facing surface

Everything an LLM session can do, and everything that shapes its requests. The executor is the native in-process one: tool calls run inside the server process, at most **10 concurrently** per batch. A tool runs side by side with the others in its batch only when it declares itself concurrency-safe — the read-only ones do (`read`, `read_image`, `glob`, `grep`, `job_list`, `schedule_list`, `list_agents`, `list_subagent_models`, the web tools; all but the first two and the web tools since 2.4.39); every other call runs alone. (Upstream's out-of-process script runtime — PTC — and the `workflow` tool built on it are removed in this fork; see [05](05-fork-changes.md).)

## Tools — `standard` preset (the default)

| Tool | What the model can do | Limits / notes |
|---|---|---|
| `bash` (Linux) / `pwsh` (Windows) | Run **one arbitrary command**, unconfined, as your user | `description` required; default timeout 60 s (cap 600 s; a timeout promotes the command to a background job instead of killing it); output kept in memory to 64 KB per stream, then spilled to a temp file (64 MB cap); child env is scrubbed (below)  On an SLR Runtime session (2.4.48) an `unload_model: true` flag asks the harness to free the model's memory while this command runs; offered only to models configured for it, foreground only. The Windows tool keeps the `pwsh` name but runs PowerShell 7 when installed and Windows PowerShell 5.1 otherwise; its description tells the model to check `$PSVersionTable.PSVersion` before version-specific syntax |
| `read` / `write` / `edit` / `apply_patch` / `read_image` | Read (line-numbered), create/replace, exact-string edit files; `apply_patch` applies one Codex-style patch — several files, add/update/delete/move hunks — in a single call (2.4.39); read images into the request | Plain filesystem, no fencing: defaults are workspace-relative but absolute paths work; read caps 2000 lines / 50 KB per call; edits are version-guarded — editing a file never observed this session fails loudly — and the same read-before-edit guard covers every patch operation. A patch is checked whole first (syntax, context match, missing files), and a rejected patch writes nothing; once it starts applying, operations run in order and **stop at the first failure without rollback** — the report lists what completed. Off switch: `applyPatch: false` on the `tool-fs` row (an unset value follows `edit`) |
| `glob` / `grep` | File-name patterns and content search via bundled ripgrep | 100 glob results (excess spilled to a file, not sampled); 250 grep matches; 30 s search timeout. A broad `glob` walks the whole workspace including ignored and hidden files (`--no-ignore --hidden`); both descriptions tell the model to pass a narrower `path` on a large workspace, and a timed-out search's error names that recovery. When ripgrep exits 2 after finding results (an unreadable path), the results stand and end with the diagnostics and an incomplete-result note; exit 2 with no results is a failure (2.4.68) |
| `job_output` / `job_list` / `job_kill` | Manage background jobs (from `run_in_background` or timed-out commands) | 10 concurrent jobs per owner; `job_output` waits up to 30 s (cap 600 s). A job stays live until every process its command spawned has exited (2.4.30) — `job_kill` reaches those processes even after the command itself returned |
| `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete` | Persistent session reminders: deliver a prompt into the same session at a time or cadence | Stored in DSH_HOME (survives restarts); delivery only while the server runs — due tasks fire on the next launch |
| `skill` | Load a skill's full body from the catalog (below) | Catalog published every step as `<available_skills>` |
| `get_goal` / `create_goal` / `update_goal` | Drive automatic continuation rounds toward an objective | Creation requires a direct human request; blocked/goal-round caps fence runaway loops; automatic rounds wait for progressing subagents and the agent's live background jobs |
| `todo_write` | Replace the session todo list | Parallel in-progress allowed |
| `ask_user_question` | Blocking structured questions with options | Untimed in the web UI |
| `web_search` | DeepSeek's search API (a full auxiliary model request) | Advertised only when a `DEEPSEEK_API_KEY` credential resolves; 60 s; 1–4 queries, ≤8 results |
| `web_fetch` | Anonymous GET of any public-looking http(s) URL | See [03](03-host-and-network.md) for the exact guard list and its gap; no cookies, plain UA, same-origin redirects only, ≤5 hops, 5 MB / 100 k chars, 30 s |
| `present` | Declare up to 4 files as the turn's deliverables (cards in the UI) | Files must exist |
| `mcp__<server>__<tool>` | One entry per tool exposed by a configured MCP (Model Context Protocol) server | Configured per profile — see MCP servers below; absent until a server connects |
| `subagent` | Start an independent child agent in-process; returns immediately | Depth cap 1 (children cannot spawn grandchildren); model selectable per child |
| `subagent_fork` | One-shot fork of the parent conversation (KV-cache-friendly) | No model-selection args |
| `list_subagent_models` | List routes allowed for child selection | |
| `send_message` / `interrupt_agent` / `list_agents` | Message/stop/list continuable children | Lineage-authorized |
| `exit_plan_mode` | Submit the plan for user approval (plan mode only) | Plan-mode rules injected while active |
| `plugin_manager` | Install/enable/disable/remove plugin bundles (pnpm → npm registries) | **Live in this preset** — network capability; see [03](03-host-and-network.md). Builds scripts run only after explicit conversational approval |

Shell child processes get a scrubbed environment: anything matching `KEY|PASSWORD|SECRET|TOKEN` (case-insensitive) and all `DSH_*` variables are removed; `NO_COLOR`, `TERM=dumb`, `PAGER=cat` are forced. Conversely the child receives `DSH_HOME`, `DSH_SESSION_ID`, `DSH_PROFILE`, `DSH_WEB_URL`.

### The model unload (2.4.48)

When the session runs on an SLR Runtime endpoint, the harness can free the served model's memory around a foreground shell command — up front when the command matches the GPU list or carries `unload_model`, and during any foreground command when free memory is about to run out (the watcher fires at a 1.5 GB reserve, or earlier by the command's take-up pace). Every rule is gated on the model's **measured** footprint (`GET /memory`, SLR Translator ≥ 3.094): unloading happens only when the model holds at least 512 MB (VRAM + RAM) worth freeing, and never when the runtime reports the model as not loaded. On older runtimes the measured gate is unavailable — the up-front rules keep firing, the watcher stays quiet. One marker line lands in the command's result; the model reloads on the session's next request (a re-prefill — the KV cache is gone, though a warm server-side prompt cache often absorbs most of it). Off switch: the `slr-unload` plugin's `enabled` toggle (the SLR Runtime card on the Models page); the flag is offered only to the models listed under it. See [04](04-data-and-settings.md) for the options and [03](03-host-and-network.md) for the endpoints.

### The app tools (fork addition)

Seven tools — `app_start`, `app_look`, `app_click`, `app_type`, `app_key`, `app_go`, `app_stop` — with which the model starts and drives **programs and web pages** off your screen: a GUI tool, an installer, a game, a web app. Every action returns the target's fresh state as a numbered element list, so an action costs one call; an element number that no longer names the same element is refused with the current state included. Where the programs run is the platform's driver, never your desktop's foreground: on Linux a private per-session desktop, on Windows real windows flagged un-activatable at the bottom of the stack, on any platform web pages as background tabs of the bundled browser. The model has **no operation that raises a window, switches a tab, or takes focus** — you watch in the Apps panel and bring something forward yourself. The seven tools include clearer descriptions that point pages at `app_start { url }` (not a browser executable as `command`) and say that nothing raises a window or takes focus; `app_go` on a program names `app_start { url }`, and a start that shows no GUI window or only a console window names the real-executable and `app_start { url }` alternatives. Both drivers follow launcher/wrapper child windows (Linux by the target's isolated workspace, Windows by the launched process tree), and Windows ignores console host windows as targets. While the tools are offered, a tool-scoped system-prompt section (`tool:app_runner`) tells the model to use them for interactive GUI programs and web pages; a model that cannot view images gets the text-only variant and is told to stop and report an empty element tree instead of retrying, while a viewing model is pointed at `app_look { screenshot: true }`; the empty-tree observation carries the same capability-aware note. The seven schemas plus that guidance paragraph are fixed per offered request; `app_look`'s `screenshot` rides only for models that view images. The tools ride the `standard`, `cordis`, and `ptc` presets; `minimal` omits them. Off switch: the `app-runner` row's `enabled`/`models` (no settings page yet). See [03](03-host-and-network.md) for what runs where and [05](05-fork-changes.md) for the feature and its limits.

### Preset differences

- **`ptc`** — same as standard; both plugin tools stay disabled. (Its PTC executor row is disabled by the fork — see [05](05-fork-changes.md).)
- **`cordis`** — standard plus the `cordis` inspection tool and composition skills; `plugin_market` (market-index browsing) also becomes live.
- **`minimal`** — persona only, images read-only, compaction, and **stateful shells**: a PTY terminal plus `bash`/`pwsh` variants whose state persists across calls (300 s timeout). No skills, web, subagents, jobs, schedule, goal, plan mode, ask-user, or app tools. Note: the persistent pwsh description claims "no internet access" — upstream text; the shell is not network-restricted.

## Slash commands

`/compact` (manual context summarization — the only engine compaction left), `/goal …` (manage the session goal), `/feedback <text>` (records feedback — see telemetry in [03](03-host-and-network.md)), `/export` (download the session log), `/plan [off|message]` (toggle plan mode), `/model` (UI-only model picker).

## Skills

Skill roots, highest precedence first: project `<root>/.dsh/skills` → `<root>/.agents/skills` → runtime → preset `customSkillDirs` → `$DSH_HOME/skills` → `~/.agents/skills` → **bundled workflow skills** (lowest). Roots are watched; catalogs update live.

The bundled set is **seven workflow skills rewritten for this fork** (2.4.13; `test-driven-development` returned 2.4.36), derived from superpowers 7.0.1 (MIT) for DSLRH's audience — small local models doing small projects, often with no repository:

| Skill | Role |
|---|---|
| `using-workflow` | Check the catalog before acting; skip skills for trivial asks; dsh tool names (renamed from `using-superpowers` at 2.4.36) |
| `brainstorming` — stage: spec | Clarify open requests, settle the approach, write the short `SPEC.md` (`Status: draft`) |
| `working-in-steps` — stage: execute | Spec → todo list → one verified step at a time; updates edit existing files |
| `test-driven-development` — stage: execute | One failing test first, watch it fail, minimal code, watch it pass, refactor |
| `systematic-debugging` — stage: execute | Read the error, reproduce, one change at a time, three strikes → rethink |
| `verification-before-completion` — stage: execute | Run the real command and quote its output before any "done/fixed" claim |
| `dispatching-parallel-agents` — stage: execute | Genuinely independent tasks → one focused `subagent` each |

The **spec loop** is the spine: non-trivial work gets a short `SPEC.md` in the working folder (goal, approach, requirements, non-goals — a screenful, plain language, headed by a `Status:` line). The user approves it and can point at it when the model drifts; `working-in-steps` re-reads it before claiming done; requirement changes update the spec first. Upstream's repo-centric skills (git worktrees, branch/PR lifecycle, subagent implementer/reviewer pipelines, skill-authoring meta-process, maintainer bug-report bundling) are deliberately absent; their kernels live inside the seven above. The set stays small — short enough for a small model to hold, and the per-step catalog block shrank with it.

**Auto-bootstrap:** once per session, on the first prompt that doesn't already invoke a skill, the harness injects `using-workflow` as if the user typed `/using-workflow` (re-asserted once if compaction drops it). Off switch: **Settings → General → Auto Workflow**.

**Workflow stages** (2.4.36): every skill except the router tags its stage (`metadata: { stage: … }` in the frontmatter). The session's stage is a durable log fact (`workflow/stage`): the workflow arms the first time a staged skill is invoked, the catalog then shows only the current stage's skills (plus untagged ones), and a short discipline section rides the system prompt naming the stage and its rules — while the spec is open that means *no implementation before approval*. Approval is the user's call: **`/spec approve`** (or the model flipping SPEC.md's `Status:` line to `approved`, which the harness honors) moves the session to the execution stage — the catalog switches to the execution skills, and the brainstorming instructions are **retired from the visible surface** (a one-line tombstone replaces them; the session log keeps the originals, so folds and searches still see them). `/spec reopen` goes back. Sessions that never invoke a staged skill are untouched: full catalog, no section.

## MCP servers

External MCP (Model Context Protocol) servers add their tools to every session under stable `mcp__<serverName>__<tool>` names (the same shape Claude Code and Codex use: two servers may both expose `search` and coexist). Two ways to configure them; both can be mixed: to configure them; both can be mixed:

- **Settings → MCP Servers (2.4.14)** — the fork's management page: add/edit/enable/disable/restart servers live; definitions persist in the single JSON document `$DSH_HOME/storages/mcp_servers.json` and survive restarts. Transport choices: **stdio** (spawn a local command, e.g. `npx -y camofox-mcp@latest` or `x64dbg-automate-mcp`) and **streamable-http** (a URL, e.g. `http://127.0.0.1:3000/mcp`). Per-server tool-call timeout (default 60 s), auto-reconnect with backoff after a lost connection, image results when the model accepts images, server instructions injected as literal text (MCP prompt templates are unsupported).
- **Manual profile rows** — a `dsh-mcp-client` row in `dsh-home/profiles/<profile>/cordis.patch.yml`, exactly one server per row. The row **must sit under `- insert:`** — a bare top-level row is silently ignored by the patch loader (verified: clean boot, no error, no tools). Shape:

  ```yaml
  - insert:
      - id: mcp-camofox
        name: '@deepseek-ai/dsh-mcp-client'
        config:
          serverName: camofox
          transport: stdio
          command: npx
          args: ['-y', 'camofox-mcp@latest']
          env:
            CAMOFOX_URL: 'http://localhost:9377'
  ```

Server tools join the standard preset's tool list (no per-preset MCP opt-in); the `minimal` preset's persona-only posture still strips them. Tool names survive restarts and reloads while the server keeps the same tool name. A duplicate `serverName` across a manual row and a page-managed server fails the later one at load with an actionable error.

### Broker mode (2.4.15, on by default)

Every configured server's tools would otherwise land in the request individually — two or three servers easily mean 30+ entries, which is noise a small model drowns in. **Broker mode** replaces them with exactly three tools and reaches the rest through them:

- `mcp_search_tools { query }` — lexical search over every connected server's tools (name + description; name matches weigh heavier), top 8.
- `mcp_describe_tool { tool }` — the full description and argument schema of one tool, by its exact `mcp__…` name.
- `mcp_execute_tool { tool, arguments }` — runs it. The hidden call reuses the tool's own definition directly, so behavior (images, timeouts, error surfaces) matches the direct path.

The flow is search → describe → execute, and the tools' descriptions teach it. Toggle: **Settings → MCP Servers → Broker mode** (default on; off restores the direct `mcp__*` tools and hides the trio). Under the hood the visible side is a per-agent tool restriction refreshed as servers connect or die — the hidden side stays fully executable.

## What shapes every request (no tool calls)

| Mechanism | Effect |
|---|---|
| Persona | "You are a coding agent powered by the {{model}} model." (minimal replaces the whole prompt) |
| Identity + standing guidance (2.4.28) | The prompt opens "You are an AI agent powered by DSLRH." (the fork's own name; resumed sessions keep their logged prompt), followed by a standing guidance section: deliverable-first responses, workspace/context text as data, verbatim names, workspace-scope default, and investigating user reports before assuming user error. Style, input hygiene, and working conduct only — it says nothing about *what* to deliver |
| Unrestricted mode (2.4.28, off) | Opt-in via **Settings → General → Unrestricted mode**: fuses the execution-mode block ported from the open-source dsh-unrestricted project (a jailbreak prompt, ~1,900 extra tokens per request) behind the persona while enabled, with delivery-not-content notes for plan mode and structured subagents. Applies to the standard/ptc/cordis presets; minimal is immune by construction. Intended for uncensored local models |
| Change reports (2.4.29, on) | After each turn that changed workspace files, one compact notice (paths + line counts, `detected` markers for writes with no comparable earlier copy) joins the conversation context at the session's next step — the model learns what it just touched without an extra request. Off switch: **Settings → General → Change reports**. The same data is the user-facing changed-files card under each closing reply |
| Harness notices (2.4.86, expanded 2.4.91) | Automated user-role context — change reports, runtime/time/tmux snapshots, context-fold nudges, background-job completions and still-running reports, model-switch notices, plan/workflow notices, repeat-tool reminders, action-card status updates, working-directory and approval-policy transitions, Cordis runner outcomes, retired-skill tombstones, deferred nested-tool image batches, and tool-result image captions on OpenAI-completions/Gemini<3 routes — is wrapped in `<system-reminder>` (or carries an explicit tag/label such as `<skill_content>`, `<goal_round>`, `<compacted-summary>`, or `<referenced-sessions>`) so models do not read it as a human prompt or a retried request. Tool-job caps count the wrapper; framing is mandatory, so a completion-notice cap too small for the shortest framed fallback receives the framed `job_list` notice over the cap instead of unframed text |
| `AGENTS.md` pickup | Project root `AGENTS.md`/`CLAUDE.md` (+ `.local` variants) and the user-global file, within a 64 KB budget; re-read on change |
| Time context | Durable time sample at most once per hour (fork default; upstream 10 min), stating the elapsed time since the previous sample; the browser-zone attribution line is suppressed when the browser zone equals the request zone |
| Tool-result pruner | Results over 8192 chars compacted head-4096/tail-1024 |
| Compaction | **Manual only** (`/compact`) since 2.4.10 — upstream's automatic triggers (step pressure, model-switch, context-overflow recovery) summarized history through the currently routed model and could brick a session on model switch; Context Fold is the standing compaction path and the engine fallback stays available by hand |
| Spill policy | Tool results over 12.5 k tokens go to a file; the model sees a notice + path |
| Image offload | On image-budget rejection, oldest images become placeholders and the request retries. Since 2.4.39 an oversized image is first re-encoded — lower quality, then smaller dimensions, always from the saved source — toward the model's per-image byte cap (default 1 MB) instead of being refused |
| Repeat reminders | Nudges after 3/5/8 identical consecutive tool calls. Waiting does not count: a successful `job_output` or `ask_user_question` call (and `wait_agent`, where that tool exists) restarts the count (2.4.39) |
| Timeout policy | Per-tool deadlines (`web_fetch` 30 s, search 60 s, glob/grep 30 s) |
| Retry / quota-reset | Up to **5 automatic retries** for transient failures — empty response, request rejection (`INVALID_REQUEST`, including provider-routed HTTP 400/413/422 rejections because OpenRouter/NanoGPT may rotate upstream providers, 2.4.72), rate limit, server error, timeout, network drop, and a malformed tool call (`INVALID_TOOL_ARGUMENTS`, 2.4.39) — with exponential backoff (500 ms → 10 s, 10% jitter) honoring `Retry-After`; a provider-named usage-window reset is slept through exactly, up to 6 h (fork addition), using `x-log-id` timestamp headers when present to infer the provider clock (2.4.77). Per-provider **Retry policy** under Settings → Models (2.4.39) and a global **Default retry policy** (2.4.76) on the `llm` service: Transient errors or All errors, the retry count, the error codes and the backoff; a provider policy overrides the global default, and both apply live |
| Continue generating | After a turn ends in one of those transient failures (including `INVALID_REQUEST`, 2.4.72), an empty composer shows a play action that starts a new turn from the committed history without sending text (2.4.39). Its allowlist is fixed: the retry policy's settings do not widen or narrow it |
| Stream idle timeout | A request is aborted when the provider sends **nothing** for 2 h (fork default; upstream was 5 min). Per-provider field **Stream idle timeout (ms)** under Settings → Models → provider → customized. Do not lower it blindly for local runtimes: a cold big-context prefill streams nothing until the first token, and each timeout-retry restarts that prefill from zero |
| Session title | **One extra model request per session** (first prompt) — routed to the session's own provider, i.e. your local server |
| Plan mode | Rules injected only while active; tool catalog unchanged for cache stability |
| Goal driver | Automatic continuation rounds while a goal is active |
| Context Editor / Fold | Fork additions: request capture + surface edits/exclusions/overrides (plus per-message **edit & resend** in Chat and **Exclude to end**; exclusion stubs show what they removed); model-driven reversible folds (`compress`/`decompress`/`search_context`/`acp_status`) that carry folded human user messages and workspace instructions verbatim in the checkpoint and refuse a summary without an `Open objectives:` line (2.4.56); six required summary sections, a hard no-savings refusal, fold-index topic/seq-span/signed-delta/preserved-label previews (also listed by an empty `search_context` query), full-fidelity block rendering with read-only offset-paged `decompress`, and explicit `startSeq`/`endSeq` ranges with protected-message and tool-pair refusals (2.4.60), with a growth nudge repeating every 10% of the window of new growth (2.4.59; ~26k on 262k, 100k on 1M) and no notice below 20% (2.4.79) whose wording escalates by usage on every window size — informational below 50% of the window *and* below 300k tokens, advisory from 50% or 300k, demanding from 70% or 600k, urgent from 85% (`nudgeUrgentRatio`) — and an urgent notice repeats each step until a fold lands (boundaries configurable; no reminder when the window is unknown; 2.4.67, 2.4.79, 2.4.81) — see [05](05-fork-changes.md) |
| Context-window output clamp | Derived assistant history carries the durable event's usage, and the pi-ai adapter maps it into pi-ai history so its context clamp subtracts provider-reported prompt usage instead of estimating the whole conversation from characters; high-context turns keep the real remaining output budget instead of clamping `max_tokens` to 1 (2.4.81) |
