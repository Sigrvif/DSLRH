# DeepSeek Harness (dsh) — Offline Bundles

Self-contained, offline-usable builds of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
for **Linux x64** and **Windows x64**, prepared for local testing against the
**SLR Runtime** (the llama.cpp server bundled with SLR Translator).

Each bundle folder carries everything dsh needs at runtime — the Node.js
runtime, the harness with all its dependencies, and the platform's native
modules — so nothing is downloaded or installed after unpacking. No internet
connection is required to run it.

| Bundle | Platform | Contents |
|---|---|---|
| `DSLRH-Linux/` | Linux x86-64 (glibc) | dsh 0.2.2-alpha.2 fork + Node.js v24.22.1 |
| `DSLRH-Windows/` | Windows 10/11 x64 | dsh 0.2.2-alpha.2 fork + Node.js v24.22.1 |

The bundles carry a **fork of dsh 0.2.2-alpha.2** (the pristine upstream
release): **DSLRH** (DeepSeek Local Runtime Harness) — the same harness
with the native Context Editor integrated, the local-testing defaults
summarized under [Adjustments in this package](#adjustments-in-this-package),
and one upstream subsystem removed on purpose (the command sandbox). Each
bundle carries a package version in `VERSION.txt` and in its archive name
(`dslrh-linux-x64-v2.4.15.7z`, `dslrh-windows-x64-v2.4.15.7z`).

Each bundle also ships a **windowed GUI that needs no installed browser**
(`dsh-gui` / `dsh-gui.cmd`): a bundled [LibreWolf](https://librewolf.net)
browser (official portable build) opens the Web UI in its own window, so dsh
works even with a broken or missing default browser. See
[Windowed GUI without a browser](#windowed-gui-without-a-browser).

Both bundles were verified against SLR Runtime b11429 (SLR Translator 3.080)
serving `qwen35-4b-paperwitch-q8.gguf` (with its DFlash draft auto-paired by
the runtime): the model answers through dsh's Web UI configuration, its
headless one-shot mode, and the Context Editor was verified end to end — an
edit made in the tab changes the next request's payload on the wire and
survives a restart.

## Documentation

The `docs/` folder inside each bundle is the systematic reference for the
whole package, written from a full source audit — start there before
assuming behavior:

| File | Answers |
|---|---|
| [docs/01-what-it-is.md](docs/01-what-it-is.md) | The pieces, boot flow, profiles/presets/patch layers, who can connect |
| [docs/02-model-surface.md](docs/02-model-surface.md) | Every tool, slash command, and skill the model gets; what shapes each request |
| [docs/03-host-and-network.md](docs/03-host-and-network.md) | Every process spawned, file written outside the bundle, and network endpoint — including telemetry and the `web_fetch` guard list |
| [docs/04-data-and-settings.md](docs/04-data-and-settings.md) | The `dsh-home/` layout, session-log format, settings namespaces, environment variables, CLI |
| [docs/05-fork-changes.md](docs/05-fork-changes.md) | Every deliberate difference from upstream, why it exists, known limitations |

This README stays operational: starting, connecting, troubleshooting,
upgrading.

## Quick start

### Linux

```sh
cd DSLRH-Linux
./dsh                     # starts the Web UI at http://127.0.0.1:3080
```

### Windows

```bat
cd dsh-windows-x64
dsh.cmd
```

Running the launcher **without arguments** starts the Web UI (so
double-clicking `dsh.cmd` works too). The launcher prints a URL with a
one-time login token and opens the default browser. If you would rather not
use the installed browser at all, start the bundled windowed GUI instead
(next section). To skip any browser: `./dsh web --no-open` /
`dsh.cmd web --no-open`. Keep the console window open while dsh runs;
closing it stops dsh.

## Adjustments in this package

These bundles are a lightly adjusted fork for local testing; the complete
list with rationale is in [docs/05-fork-changes.md](docs/05-fork-changes.md).

- **No command sandbox.** Upstream confines the agent's shell commands: the
  permission presets (Read only / Workspace write / Full access) select a
  confinement level, and the Windows backend enforces it by rewriting the
  NTFS security descriptor of the chosen project folder — standing deny ACEs
  and a Low integrity label that are never revoked, even after dsh exits.
  This package removes the sandbox entirely: every command runs unconfined,
  project folders are never touched beyond the files the agent writes, and
  the preset picker is gone from the composer (there is nothing to pick).
  The `workflow` tool went with it — it executed model-written scripts
  through the sandboxed runtime. If a test ever genuinely needs isolation,
  isolate the machine (a VM), not the folder.
- **Telemetry off.** The launchers disable feedback telemetry; no packet
  leaves without you re-enabling it (details in
  [docs/03-host-and-network.md](docs/03-host-and-network.md)).
- **Dark mode by default; no first-run dialogs.** The Web UI starts with the
  dark palette (the bundled LibreWolf always reports "light" as an
  anti-fingerprinting measure, so "follow the system" never turns dark), the
  "Preview Notice" is pre-acknowledged, and no key-warning dialog opens by
  itself. The DeepSeek provider is not touched: **Settings → Models** still
  lets you add a DeepSeek API key or account exactly as upstream.
- **The native Context Editor and Context Fold** (the fork's headline
  additions — next section and
  [docs/05-fork-changes.md](docs/05-fork-changes.md)).
- **The MCP Servers settings page** (2.4.14 — own section below; npx-based
  servers spawn against the bundled Node.js).
- **A self-healing workspace picker** (2.4.16). On Linux the native OS
  chooser (zenity, then kdialog) is only used when it actually starts: at
  boot the harness runs `--version` on the chooser instead of trusting the
  binary exists, and a chooser that cannot start (a partial upgrade leaving
  libadwaita newer than gtk4 kills zenity with a `symbol lookup error`
  before any dialog) automatically falls back to the in-app directory
  browser — workspace creation keeps working with no OS dialog. Failures at
  pick time fall through zenity → kdialog, and a final error names each
  tier's cause instead of a doubled `Command failed` wall. Details below in
  "Host requirements".
- **A local-test settings posture.** The Models tab ships with the
  **SLR Runtime** preset as its top entry (see the SLR section below); the
  add-provider card opens on the "Custom model API" flow; the version row
  names both the dsh base and the fork package version; the Built-in plugins
  page has a "Fork additions" tab describing what this package carries
  beyond upstream.
- **License paperwork rides every bundle** (2.4.18). The package root
  carries upstream's `LICENSE` (MIT) and `THIRD_PARTY_NOTICES.md` beside
  this README, so the archives state their own terms; every bundled npm
  package keeps its own license file inside `app/node_modules`.

The theme and dialog defaults live in one file,
`app/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml` (search for
"Local-test fork defaults"). The Context Editor is part of the fork's
source; if you replace the `app/` tree with a stock installation, both the
editor and the defaults are gone (a stock npm dsh works, minus these
additions).

## The Context tab

Every session gains a third view next to **Chat** and **Trajectory**. It
answers one question: *what exactly will the model receive next, and what
has it received so far?*

- **Context pane** — every model-visible message of the session (system
  prompt, runtime context, your messages, answers, tool outputs) with a
  token estimate per row and for the whole request. Each row can be
  **edited** (text replaced in place, reasoning signatures handled), or
  **excluded** (removed from every future request; the timeline hides it
  too). Edits keep their original text — **Restore original** puts
  it back exactly. Multi-row selection supports batch edits and batch
  exclusion.
- **Requests pane** — the log of the last requests actually sent to the
  model provider (every request, including auxiliary ones like session
  titles), each expandable to the full JSON payload.
- **Tools & params pane** — remove or restore tools for this session and
  override generation parameters (temperature, max tokens, stop sequences,
  penalties). Overrides apply to agent turns and survive restarts.

Edits are durable session events: they persist across restarts, survive in
forks, and restore exactly. Selective condensation (summarize a chosen range
through the official compaction protocol) is available from the row
selection.

**Edit & resend in Chat (2.4.19)** — every sent message gains a pencil next
to Copy. It turns the bubble into an editable box; **Save & resend** removes
that message and everything after it from the model's context (one confirm;
restorable here in the Context tab) and sends the corrected text as a new
prompt. Stopped a broken prompt? Fix the typo and go — no exclusion walk
required. Exclusions and edits fold out of the live transcript immediately
(2.4.21) — no reload needed to see them take effect. The editor edits text only (attachments are not carried over), and
injections tied to the original send (session references, skill loads) stay
in context. In the Context tab, **Exclude to end** does the same truncation
with one confirm, and an excluded range now shows *what* it removed —
`Excludes #5–#12` plus the original text — instead of a bare `(excluded)`
row.

Alongside the tab, **Context Fold** lets the model itself compress consumed
conversation into summaries it writes, through four ordinary tools:
`compress` (fold a consumed range — a prefix tail or an explicit
`startSeq`/`endSeq` range — into a required structured summary that must
save tokens), `decompress` (read originals back read-only, paged by offset,
with tool calls and non-text blocks preserved), `search_context` (keyword
search over summaries and originals; an empty query lists folds with topic
previews), and `acp_status` (usage + fold ledger with seq spans, signed token
deltas, and preserved-context labels). Folds are reversible, take effect on
the next model request, survive restarts, and never destroy the original
messages. Gentle nudges prompt the model as context grows. Adapted from the
open-source billion-context project (MIT + attribution) and re-built
natively on dsh's session log — no proxy involved.

## Background jobs (2.4.27)

Every shell command the model runs is registered as a **job** and shows in
the session header's **Jobs** button — a popover with a live count badge,
per-job status, the command, its OS pid, the elapsed runtime, and a
two-press stop button per running row. While anything is live the popover
opens itself; closing it keeps it closed until the work settles and
something new starts. The model also hears about its own survivors: a
periodic report (at most once per twenty minutes, and only when the model
is already working — never waking an idle session) lists still-running
background jobs so a forgotten `sleep` or dev server comes back to its
attention (`job_kill` stops one; `job_output`/`job_list` inspect). Closing
the harness kills the whole process tree of everything it started; MCP
servers and the included browser terminate through their own lifecycle.

## The apps: the model runs anything, nothing it does moves your focus (2.4.49–2.4.53, testing builds)

Seven tools — `app_start`, `app_look`, `app_click`, `app_type`, `app_key`,
`app_go`, `app_stop` — with which the model starts and drives programs and
web pages off your screen. Linux runs them on a private per-session desktop
(the archive now ships `compositor-runtime/`: sway and grim with their
library closure, verified against the machine-library floor); Windows runs
them as real windows flagged never-activate at the bottom of the stack,
driven by a helper compiled on the machine from source the archive ships;
web pages are background tabs of the bundled browser over WebDriver BiDi.
The right-Sidebar **Apps** panel is the user's window on all of it — live
view, action log, Take over, Show tab, Stop — and the model has no
operation that raises a window or moves focus. See `docs/dslrh/05` and
`docs/dslrh/06`/`07` for the behavior, the limits, and the testing round.

**2.4.50** carries the first Windows round's findings: the helper compiles
and reads correctly on real .NET (the managed UI Automation has no
`LegacyIAccessiblePattern`; honest element boxes and per-element
clickable/editable flags; typed text goes in as characters to the window's
focused child; the selftest's `keys` verdict reads back through a
Value-pattern edit or the document's Text; the close test ends clean), and
the Apps panel's body mounts in the real client composition — the
`remote.appRunner` namespace read that crashed every render now happens in
a scope that declares it, with a real-browser regression test in the web
suite. Known limits learned on hardware are recorded in `docs/dslrh/05`:
posted input reaches the focused child; apps can raise their own dialogs;
UWP/Store apps (`calc.exe`) cannot be tracked; a stray external WebDriver
session on the debugging port blocks page targets until the browser
restarts.

**2.4.51** carries the second Windows round's findings: the helper no longer
reveals a program's hidden system windows on launch (GDI+, .NET Broadcast,
IME, ComboLBox — programs like mspaint and WinForms games latched onto those
instead of their real window), a focus guard returns the user's foreground
immediately when a pinned program's menu bar, modal dialog, or window takes
it despite the never-activate flag (Take over and Hand back still win), the
panel's live-view wheel scroll reaches the right child with the Win32 sign
and scale, and typed case survives live-view input. All applied and
re-verified live on the Windows box before packaging.

**2.4.52** carries the Linux round's findings — the shipped 2.4.51 could not
start a single program on the Wayland box. The desktop's runtime dir moved
off the install path (its D-Bus socket added 51 bytes to the tree path, and
dbus-daemon refuses paths of 100 bytes or more; a too-deep `TMPDIR` is now
refused up front with the limit named, and a child's stderr is part of the
failure instead of being discarded). The bundled `compositor-runtime/` is
self-contained again: one `DT_RUNPATH` pass covers every ELF including the
soname aliases, `libgudev` is forced into the closure, and `verify` loads
`sway --version` and `grim -h` in production shape and audits what the
loader opens — the shipped runtime failed that gate with the exact
`g_once_init_enter_pointer` error the box reported. A start that fails takes
its children and directories down, and a harness killed outright is swept on
the next start. Programs keep their own `HOME`/`XDG_*` and do not inherit
the user's `XAUTHORITY`. The wheel is bound to the axis version and sent in
`wl_pointer` v8+ units (120 per notch); the frame that delivers it is fixed
in 2.4.53. Typing returns once the tree carries the text (~800 ms cap). No
windowed desktop is claimed: the hidden desktop is this build's Linux mode,
and the nested-compositor mode is deferred. Applied and re-verified on the
Wayland box (Arch, KDE 6.8, AMD Vega).

**2.4.53** fixes the wheel's frame. wlroots keeps one pending axis event per
axis and delivers it only on `frame()`; the driver's `axis_stop` arrived in
the same frame and replaced the scroll with zero, so the panel's live-view
wheel and the model's scroll actions moved nothing although the seat's
version-2 requests were valid (the round's scroll evidence had come from the
compositor's own seat buttons, not from the virtual pointer). The frame now
carries the source, the discrete and smooth events, and the frame — no stop;
the wheel moves the pointer to the position the panel rolled it over; and a
smooth wheel's sub-notch deltas carry between events, so a touchpad adds up.
The live driver suite can run against the archive's own runtime
(`DSLRH_TEST_RUNTIME=<extracted tree>/compositor-runtime`) on a stock KDE
Plasma box with no installed compositor: such a box already supplies the
D-Bus daemons, the at-spi2 registry, and Xwayland from Plasma's own
dependencies, and everything a desktop does not ship is bundled. Verified on
the Wayland box (model scroll both ways, panel wheel, live suite green).

## Complete system-notice framing (2.4.91, testing build)

Every automated conversation notice now carries an explicit model-visible frame or tag. Working-directory transitions, approval-policy switches, Cordis runner/handler/render/guard outcomes, and all bounded background-job completion fallbacks use `<system-reminder>`; deferred nested-tool image batches are labelled as tool output rather than a user message; retired skill tombstones are framed; optional Claude/Codex hook context and blocking-stop steering are framed; and tool-result images that pi-ai replays as synthetic user messages on OpenAI-completions and Gemini<3 routes carry a `<system-reminder>` caption naming them as tool output. Background-job completion notices always keep their frame: a producer cap smaller than the shortest framed fallback receives the framed `job_list` notice over the cap rather than unframed text.

## Load earlier skips folded history in Chat (2.4.90, testing build)

Compaction hides folded ranges in Chat, but the underlying Session history pages are still cut by raw messages. A page could lie entirely inside a hidden range, so clicking **Load earlier** revealed nothing or only a few rows and had to be clicked repeatedly. Chat now keeps paging until a visible history page (50 user/Assistant rows) arrives or history ends, while retaining the reader's scroll anchor.

Compaction checkpoints also carry a deterministic preserved-context block ahead of the model-written summary, holding folded user prompts with instructions and workspace instructions that remain active context. The Chat marker now displays that block too (with only the structural HTML comment markers removed), so a reader can see which earlier instructions are still in context and does not repeat them assuming they were folded away.

## Superseded compaction history stays in Trajectory (2.4.89, testing build)

Chat shows only active elements; superseded compaction summaries remain in the session log and are visible as Compaction entries in the Trajectory tab. Checkpoint replacements retire only older checkpoint markers from the active surface, so old `compaction/start`/`summary` records and folded messages stay readable in Trajectory. Checkpoint rows also keep their own location rather than borrowing a cited message's slot.

## Active-only compaction markers in Chat (2.4.88, testing build)

Chat now shows only the compaction checkpoint that is still on the active model surface. Superseded fold markers remain in the session log and other tabs instead of appearing as historical Chat rows; paged loading applies newer checkpoints' citations across the complete loaded window so older pages cannot resurrect a retired marker.

## Restored rows keep their original Chat slots (2.4.87, testing build)

Restored prompts, assistant steps and tool rows now present at the original slots they cite instead of at the log tail, so restored reasoning and its tool cards interleave in chronological order. Restored rows are exempt from Chat's folded-range reduction, and restored tool results keep their call cards visible. Expanding a checkpoint still restores nested checkpoints inside it together.

## Notice framing and Chat restore fixes (2.4.86, testing build)

Automated harness notices and snapshots — change reports, time/runtime/tmux readings, context-fold nudges, background-job notices, model switches, plan/workflow notices, repeat-tool reminders and action-card status updates — are now framed in `<system-reminder>` like workspace instructions and skill catalogs, so small local models do not mistake them for new human prompts or harness retries. Restoring a checkpoint in the Context tab now removes the old tail copies from Chat, keeps restored prompts visible outside the folded range, and puts them back into their original turns.

## App guidance, launcher support, and wrapper errors (2.4.85, testing build)

The app tools now ship a tool-scoped system-prompt guidance section while they are offered (empty when disabled or filtered out; never in the minimal preset): it tells the model to use them for interactive GUI programs and pages, to open web pages with `app_start { url }` in a background browser tab rather than launching a browser executable, and that nothing raises a window or takes focus. A model without image input gets the text-only variant and is told to stop and report a target with no accessible elements; a viewing model is pointed at `app_look { screenshot: true }`. The per-model image capability is shared across every preset's app-tools half, so a vision model keeps the `screenshot` parameter. The tool descriptions and refusals now state those routes explicitly, including `app_go` on a program and a start that shows no GUI window or only a console window.

Launcher and wrapper programs now expose the GUI they start: the Linux driver finds the first window on the target's fresh workspace and closes the launched process tree, and the Windows helper follows the launched process's live descendant tree while ignoring and hiding console host windows. A `.cmd`/`.sh` wrapper that launches the real GUI is driven through that GUI instead of a cmd or console window; a launcher that still yields no GUI fails with the real-executable and `app_start { url }` alternatives.

## Deduplicated, version-aware preserved context (2.4.84, testing build)

Context Fold's preserved-context block no longer accumulates exact copies or every historical revision of the same instruction files. Exact content is stored once, the latest rendered version of each workspace instruction source replaces older sections (a removal notice supersedes the removed file's instructions), and only exact bare acknowledgement messages are omitted. Inherited blocks are rebuilt from the original session events with a single framing header; unrecognized, mismatched, or legacy instruction text remains verbatim.

## Inline paste, expanded process groups, and restart-safe fold reminders (2.4.83, testing build)

Opening a completed Turn now reveals its process groups in their open default: a group hidden with its Turn resets to the **Collapse tool groups** preference's start state (open by default), so one click on the Turn control shows the group bodies and rows. The preference still opts back into collapsed-at-start groups.

The Chat **Edit & resend** editor and the queue dock's inline editor now accept clipboard files and images pasted into the focused editor, through the same attachment rail as the picker and drag-and-drop. Text-only paste stays native; a mixed text-and-file paste adds the files and leaves the text paste to the editor.

Context-fold nudges reconstruct their cadence from durable session notices and fold records after a restart instead of treating the resumed pressure as session start. A landed fold also resets the growth gate at the folded-down baseline, so reminders continue at the normal 10%-of-window cadence after a fold.

## Prompt and queue edit attachments (2.4.82, testing build)

The chat's **Edit & resend** editor and the queue dock's inline editor now show the message's existing durable images and files and let you add or remove browser attachments before saving. Both editors share the new `conversation.promptAttachments` attachment-rail Factory, reuse the conversation draft upload registry, and release unsent browser drafts on cancel, row loss, or success.

On the Host side, prompt and queue edits accept durable attachment references already owned by the addressed row (for prompts, the Session's recorded user messages), resolve staged file receipts as before, admit newly added images through the normal image path, and reject foreign or unknown attachment references. Subagent continuations still reject durable attachment references and generic files.

## Accurate context accounting and urgent fold reminders from 85% (2.4.81, testing build)

Derived assistant history now carries the durable `assistant/message` event's top-level token accounting, and the pi-ai adapter maps that usage back into pi-ai's historical assistant messages. pi-ai's context-window output clamp therefore subtracts provider-reported usage and the trailing content estimate instead of falling back to a characters/3.5 estimate over the entire conversation; that fallback could overestimate a 92%-full million-token context enough to clamp `max_tokens` to 1, producing a loop of one-token `length` responses.

Fold reminders now turn urgent at 85% of the window (`nudgeUrgentRatio`, default `0.85`) and repeat on every step while still urgent until a fold lands, rather than waiting for another 10% of window growth. After a fold lands, the growth gate applies again until a fresh nudge fires. The other tiers, wording, and tokens-free reporting are unchanged.

## Happy Eyeballs connect timeout for high-latency links (2.4.80, testing build)

Node's `fetch()` rejects high-latency VPN, proxy or Tor routes when a TCP connect exceeds Happy Eyeballs' 250 ms per-address default. Profile boot now sets that timeout to 1000 ms before the proxy dispatcher or any plugin starts, preserving IPv6 fallback; `DSH_NETWORK_FAMILY_ATTEMPT_TIMEOUT_MS` overrides it with an integer from 10 through 2147483647 from the launching environment (restart required; invalid values fail startup).

## Fold reminder timing balances small and large windows (2.4.79, testing build)

Fold reminders keep their 10%-of-window growth cadence but no longer fire below 20% usage (`nudgeMinRatio`). Wording changes at whichever bound comes first: informational while usage is below 50% and under 300k tokens; advisory from either 50% or 300k; demanding from either 70% or 600k; urgent from 90%. The phrases, tokens-free line, baseline-cause reporting, and `acp_status` guidance keep their previous wording.

## SLR Runtime reported reasoning levels (2.4.78, testing build)

Model discovery reads SLR Runtime's per-model reasoning metadata (`reasoning_effort_levels`, `reasoning_effort_rejected`, and the `reasoning` capability object) and carries it through the discovered-model reply. The Models page seeds each adopted SLR Runtime model's `reasoningEfforts` from that metadata instead of placeholder levels: reported levels become the offered levels (rejected levels are removed), Off maps to the explicit wire value `"none"` when the runtime can disable thinking (including its thinking-token bar), and a model with no reported levels but a working off switch gets an On/Off pair (`off: "none"`, `high: "high"`). Undisclosed levels seed nothing, and explicit declarations stay untouched. The release also ports upstream `#9778`: declaring `off` states the model can disable reasoning, pi-ai reports `off` as the default effort when the profile sets no `reasoning`, and the API protocol decides what an unnamed or Off request carries.

## Preserved x-log-id header for quota-reset clocks (2.4.77, testing build)

Provider error messages now preserve the `x-log-id` response header (and timestamp-shaped request-id headers) as a `[log-id=…]` marker before the existing `[status=…]` trailer. Z.AI sends its timestamped request clock in `x-log-id`, so when a 429 quota message names a reset wall clock without a timezone the harness can infer the provider offset from that clock instead of discarding the header and falling back to UTC. Errors without these headers are unchanged.

## Global default retry policy (2.4.76, testing build)

The Models page gains a **Default retry policy** card that edits the `llm` service's volatile `defaultRetryPolicy`. Providers without their own retry policy inherit it live on later requests, while an explicit per-provider policy still overrides it; provider cards show the inherited global mode and values in their placeholders. Z.AI routes (`zai`, `zai-coding-cn`) also default wall-clock quota-reset parsing to `Asia/Shanghai` instead of UTC, so their 429 reset delays are waited for correctly within the retry cap; an explicit profile `quotaResetTimezone` still overrides it.

## Web startup probe targets the local listener (2.4.75, testing build)

The serving probe before the Web GUI URL line and browser handoff now requests the listener's own origin instead of the advertised public URL. External `--public-url` proxies are no longer contacted by this process during startup, so startup proceeds once the local serving pipeline answers; the printed/opened URL stays the advertised root. The fork-side web tests now match the shipped Settings button, explicit dark/light preference, default-open right sidebar, removed permission presets, CodeMirror viewer and PDF.js page DOM.

## Document preview and auxiliary models (2.4.74, testing build)

The document preview now renders PDFs with a bundled PDF.js worker and displays code files through a read-only CodeMirror viewer with syntax highlighting, local search and wrap controls; markdown, text, images, HTML, Excel and Office previews keep their existing behavior. Models settings gain an **Auxiliary models** section (shared default plus per-task overrides for Session titles, translation and Auto review); the base profile carries `auxiliary-model` and `auxiliary-model-{session-title,translation,auto-review}` rows. Session titles and Auto review route through the auxiliary selection, and the translator exposes an auxiliary-model provider alongside Bing, Google and the existing DeepSeek routes. The same provider catalogue and credentials apply; no endpoint is added.

## Selected upstream fixes ported (2.4.73, testing build)

2.4.73 ports the approved Tier 1 fixes from later upstream releases without moving the base: changed-files snapshots disable repository and worktree Git filters and renormalize their paths in the private index, JSONL session listing skips `.dsh-mkdir-*` staging directories and tolerates vanishing project directories, paragraph quotes keep working across folded tools, the composer plus menu survives focus restoration, a foreground shell result promoted to a background job stays generic without an inferred exit status, and system-prompt settings apply live without restarting the plugin. The connection WebSocket send signature also accepts binary payloads. Ported `#10282` was skipped because the fork's older PTC package and snapshot corpus make it more than a small port; the agent-pause user-questions fix was skipped because this base has no agent pause events.

## Request-rejection retries (2.4.72, testing build)

`INVALID_REQUEST` is now in the default normal retry policy's retryable codes, so provider HTTP 400/413/422 rejections — including transient rejections from provider-routing gateways such as OpenRouter or NanoGPT, where the next attempt may reach a different upstream provider — retry with the existing bounded exponential backoff instead of ending the turn. It is also published as a Settings retry-policy choice and included in the manual Continue allowlist. The error classification itself is unchanged.

## Background-job list closes with live work (2.4.71, testing build)

The session-header background-job popover still opens itself while live work is present, but it now closes when the last live job settles unless the user opened it themselves. A dismissal while work is live still suppresses the next auto-open until everything has settled once.

## Selected upstream fixes ported (2.4.70, testing build)

2.4.70 ports four small Tier 3 fixes: terminal input-method commits that xterm.js drops now reach the PTY, a newly added DeepSeek model row starts with image input selected, DeepSeek malformed tool arguments report `INVALID_TOOL_ARGUMENTS` before dispatch, and the document preview empty state is vertically centred.

## Selected upstream features ported (2.4.69, testing build)

2.4.69 ports the approved Tier 2 upstream changes without moving the base: faster session open and startup (cached title snapshots, lighter projection-cache records, indexed V4 retry relationships, one-pass Workspace cwd/directory reads, native historical-image base64, coalesced Session notifications, plugin-manager cold-start and display-metadata cache, workspace ripgrep file recall), archive all sessions from the Workspace menu, the self-owned Markdown math grammar and wrap-first tables, reload-persistent sidebar/right-panel widths, instant right-sidebar switches, offline connection recovery with no empty sidebar column, turn-rail gutter fit, highlighter idle warmup, dockkit chip alignment/pointer fixes, and install-detail visibility. `#9690` was skipped because it needs the unported session-panel/end-reserve CSS.

## Selected upstream fixes ported (2.4.68, testing build)

2.4.68 ports the approved Tier 1 fixes from later upstream releases without moving the base: shared error rendering and messageless cancellation reporting (`tool` failures now show a readable abort message), the gateway stream generation wait, HMR reads only evaluated modules, subagent settlement diagnostics naming the failure code/HTTP status or user stop, quote line-break/last-line selection fixes, partial `grep`/`glob` results when ripgrep exits 2 on unreadable paths, session removal reset when the Host lists the session again, Anthropic conversation-update compat fields on declared routes, pi-ai image token estimates and 2000px default request-image limits, streaming GET/HEAD body omission in the HTTP bridge, and keeping unsent question answers and queued edits in the composer. The seven app tools now mount through the standard, ptc, and cordis presets, so the minimal preset keeps its three-tool roster. Two upstream fixes were not ported: #9714 (needs pi-ai 1.7 response/overflow behaviour; this base pins pi-ai 1.3.0) and #9017 (assumes a later config-editor refactor); #9778 remains excluded by maintainer decision.

## Fold reminders escalate by usage percentage on every window (2.4.67, testing build)

The remaining-token caps added in 2.4.59 kept a million-token window in the
advisory tier until only 150k tokens remained: at 78% usage the notice still
said “Consider calling compress…”, phrasing meant for ~40%. The caps are
removed. Reminder wording now follows the usage fraction at the same
boundaries for every window size: informational below 40% while absolute usage
is under 200k tokens, advisory from 40%, demanding from 70%, and urgent from
90%. The 10%-of-window growth cadence, the tokens-free line, the baseline-cause
wording, and `acp_status`'s shared tiers are unchanged. The 20% floor and
300k/600k absolute token boundaries were added in 2.4.79 above.

## Workspace-change watcher is opt-in (2.4.66, testing build)

The per-turn recursive workspace watcher added in 2.4.29 now defaults to off
(`watchEnabled: false`). It remains available for shell writes that git
snapshots and file-tool captures cannot see, but on a large workspace its
recursive scan can take tens of seconds and delay the next model request.
Enable `watchEnabled: true` only when that extra "detected" file coverage is
worth the scan; git snapshots and file-tool captures remain on by default.

## Context Editor and standing guidance fixes (2.4.65, testing build)

The Context tab no longer labels a normal system-prompt update as an edited
row or hides its Edit button. System-prompt updates are now projected as
ordinary system rows; actual Context Editor edits, checkpoints, inserts, and
tool-result rewrites remain edited rows, and already-edited rows stay editable.
While a row is being edited it uses the full row width, hides the normal row
actions, starts with a large resizable textarea, and keeps its Save/Cancel
controls below the textarea.

The standing system-prompt guidance now adds two rules: work in the session
workspace by default and leave it only when the user asks, the workspace
references that path, or the task cannot be completed inside it; and take user
reports seriously by checking the current code, installed version, and runtime
state before blaming the user. Existing sessions pick up the updated prompt
automatically on their next request.

## Goal rounds wait for background jobs (2.4.64, testing build)

The goal-round driver used to wake an active goal at every idle point even
when the model had just started a long-running background job and ended its
turn to wait for it. Each waiting reply became another goal round and provider
request. When the jobs service is mounted, the driver now waits for the
agent's own running or stopping background jobs to settle before reserving the
next round; finished and foreign jobs do not block, and the job's normal
completion notice (or the resumed driver) owns the following turn.

## Directory watches ignore child files (2.4.63, testing build)

Chokidar's directory watch also opened a watch on each direct child file.
Moving a large file into a watched workspace on Windows made `fs.watch`
return `EBUSY: resource busy or locked` for the in-progress file, killing the
directory's change stream; the Files pane kept that error and never listed the
finished file. Directory watches now ignore every child entry and invalidate
from the directory watcher's raw OS events instead, so they never open a
handle on a locked child; the next listing shows the completed file.
File-target watches keep the filtered parent-directory watch.

## SLR Runtime loaded-model vision fallback (2.4.62, testing build)

SLR Runtime's `/v1/models` marks a model as vision-capable only when the
target GGUF's own metadata declares a vision encoder, so a text GGUF paired
with an external `mmproj` projector can still advertise
`architecture.input_modalities: ["text"]` while the loaded engine reports
`modalities.vision: true`. For the SLR Runtime route, model discovery now also
asks `GET {apiRoot}/props?model=<id>` when the listing lacks `image`; a loaded
model's `modalities.vision: true` adds **Image** to the fetched candidate.
An unloaded model, a missing or malformed `/props` reply, or a non-2xx answer
leaves the listing's types unchanged; the query uses the listing's own headers
and response-byte bound and runs only on the `slr-runtime` route.

## SLR Runtime fetches vision and reasoning metadata (2.4.61, testing build)

Two issues the 2.4.60 Windows round found on the SLR Runtime route:

- **Vision models pre-set Image.** SLR Runtime's `GET /v1/models` reply reports
  `architecture.input_modalities` (`["text","image"]` for a vision head,
  `["text"]` otherwise). Model discovery now reads listing-declared input
  modalities — `architecture.input_modalities` for SLR Runtime and OpenRouter,
  `modalities.input` for models.dev, and top-level `input_modalities` for some
  compatible servers — filtered to `text`/`image`, and carries them as
  `inputModalities`. On the SLR Runtime route a fetch fills a kept row's
  missing input declaration from that reply while preserving an explicit
  choice, and newly adopted rows copy the disclosed types.
- **SLR Runtime model rows expose Reasoning levels again.** The SLR Runtime
  route has no installed catalog, so the Models editor previously hid its
  reasoning-level control there and probed the empty installed catalog; since
  the 2.4.48 Fetch-first preset stored no example model with
  `reasoningEfforts`, fetched rows carried none and the composer's model
  picker offered no levels. SLR Runtime model rows now always expose
  **Reasoning levels** and skip the installed-catalog probe. A fetch seeds
  `off`, `low`, `medium`, and `high` (Off sends no reasoning effort) on
  adopted rows and kept rows without a declaration, while explicit
  declarations stay as edited. On SLR Runtime any non-Off `reasoning_effort`
  turns thinking on; Off is the default.

## Categorized, recoverable folds (2.4.60, testing build)

Context Fold's model-written summaries now require six labeled sections —
`Topic:`, `Decisions and constraints:`, `Files and line numbers:`,
`Commands and ids:`, `Open questions and dead ends:`, and `Open objectives:`
— validated before anything is written. `compress` refuses a fold whose
summary would not shrink the context (no override), and accepts an explicit
contiguous visible range with `startSeq` and `endSeq` (seqs from
`search_context` hits or `acp_status`), while refusing ranges that cover the
protected prefix/first task/skill invocation or split a tool call/result
pair. The receipt and `acp_status` ledger show the topic preview, fold seq
span and message count, signed `saved`/`grew` token delta, checkpoint seq,
and preserved-context labels; an empty `search_context` query lists the
ledger so the model can pick a fold to decompress without guessing.

`decompress` is read-only and pages originals by character offset at
`decompressCapChars` with a continuation line for the next page. Recovery no
longer drops non-text blocks: tool calls keep id, name, and raw arguments;
reasoning, tool-result identity/error status, image/file metadata
placeholders, tool additions/removals, and unknown blocks are all rendered,
and `search_context` indexes that same full-fidelity view. No model-facing
restore tool was added; true expansion stays a Context Editor action.

## Window-aware fold reminders (2.4.59, testing build)

The fold reminder cadence and wording were tuned for 262k small-model
windows: a fixed 30k-token growth trigger is ~11% of that window but only
~3% of a 1M window, and a 1M session at 72% with ample headroom still got
“Compress now… waiting makes the eventual cleanup lossier.” `nudgeGrowthTokens`
is replaced by `nudgeGrowthRatio` (default **10% of the context window** —
about 26k on 262k and 100k on 1M). Demand and urgent wording now require
both their usage ratio and a remaining-token cap
(`nudgeDemandRemainingTokens` 150k, `nudgeUrgentRemainingTokens` 64k), so a
1M window stays advisory at 72% while a 262k window still becomes demanding
around 70%. Those caps were removed in 2.4.67; the tiers now escalate by usage
percentage on every window size. Each notice reports tokens free and names what set the baseline
(last fold, session start, or a substantial context reduction), and asks to
fold consumed ranges once details are no longer needed verbatim.
`acp_status` uses the same tiers and reports the tokens-free figure; when the
context window is unknown no growth or pressure reminder fires.

## Restore original expands mid-history folds (2.4.58, testing build)

The Windows 2.4.57 pass confirmed the BOM broker fix, named
instances/process isolation, and the compressed-row edit draft, but
**Restore original** on a model `compress` checkpoint still failed with
`expanding checkpoint ... mid-history requires a recovery branch`. A model
fold is always mid-history: the compress tool turn follows its checkpoint,
and the recovery branch still contained the prior fold.

`expandCheckpoint` now rewrites the surface tail run from the checkpoint
slot instead of refusing a non-tail fold. A `compaction/prune` shadow price
prices the replaced run; the first original replaces the checkpoint slot and
every remaining original and later row re-materializes behind it with fresh
message ids. Edited checkpoints and earlier checkpoints nested inside a later
fold expand through their citations to the true originals. The restored rows
carry the checkpoint citation, so **Re-fold** puts the checkpoint back over
just the restored group while later rows stay in place.

## Windows round fixes: BOM settings, fold actions, and named instances (2.4.57, testing build)

The Windows 2.4.56 test pass found two functional gaps and one
development hazard. A UTF-8 BOM on the profile patch no longer rejects
settings saves: the config editor strips it before parsing and writes the
patch normalized, so the MCP Servers broker switch saves again. Compressed
Context-tab checkpoints now always show **Restore original** (using the
checkpoint expansion path, so rows restored from a fold that covered an
earlier checkpoint can be re-folded), and their summary/edit draft excludes
the preserved-context block while saving preserves it verbatim. `dsh-gui`
accepts `--instance <name>` (or `DSH_GUI_INSTANCE`) for a separate test
instance: its browser profile lives under `browser-profiles/<name>`, its
server command line and log carry the instance and `DSH_HOME`, and stale
server cleanup only stops a server of the same bundle, port, and home --
a busy port owned by another instance fails as port-in-use instead of
stopping the working harness. The MCP definitions path is documented as
the single file `storages/mcp_servers.json`.

## Queued prompts after Stop reach the dock and Continue (2.4.56, testing build)

Sending a prompt and pressing Stop before the turn claimed it left the message
looking stuck: the transcript echo showed with no edit action, switching
sessions revealed it queued, and the queue row's Steer action is disabled while
the agent is idle — while Continue stayed hidden because the inbox held queued
input. A transcript echo whose receipt proves it was parked in `next-turn` now
retires at `turn/end` (scheduling observed retirement with its attachments), so
the queue dock renders the row and its edit action. Continue and `resume()` no
longer refuse while queued next-turn input waits: the resumed turn claims the
parked prompt. Pending submissions and next-step steering still suppress
Continue.

Context Fold's `compress` now carries every folded human user message and
workspace-instruction message verbatim in a deterministic preserved-context
block ahead of the model's summary, and carries that block through later folds;
a summary without an `Open objectives:` line is refused before the log changes.
Assistant/tool facts still rely on the model's summary for the active view and
remain recoverable through `decompress` and `search_context`.

## Files-tab mentions, clearer errors, and a quieter browser (2.4.55, testing build)

The Files tab's **Reference in chat** now inserts a separating space when
the mention lands after non-whitespace, so `@path` stays one token and links
in the sent message instead of staying plain text. Unread-file errors now
name the `read` tool (`not read with the read tool — read it, then retry`),
and a multi-file `apply_patch` refusal states that requirement once per
operation with one shared remedy, cutting the repeated path and remedy text.

While the WebDriver BiDi port is up, Firefox paints red diagonal stripes
over the URL bar. The bundled browser is the harness window and remote
control is already visible in the Apps panel, so the launcher now installs
`userChrome.css` and enables user stylesheets in the bundle's
`librewolf.cfg` to quiet the stripes; the small robot cue stays. The
recorded-session fixtures are repaired (compact child fixtures and the
max-tokens continuation scenario), and this README carries the
`x64dbg-automate` and `x64dbg-mcp-server` recipes.

## LibreWolf 162 and the tool surface (2.4.54, testing build)

The bundled browser — the `dsh-gui` window and every `app_start { url }`
page the model opens — moves from LibreWolf 158.0.1-2 to **162.0-1**
(Firefox 162.0; builds 2026-12-09). It renders arbitrary model-visited web
content with the user's own privileges, so its refresh is part of the
package, not an optional extra: the payloads are the official Linux AppImage
(extracted from its SquashFS; no FUSE) and the official Windows portable
zip's inner `LibreWolf/` directory, with the source sha256s recorded in the
release notes. The update recipe lives in `bundle-tools/README.md`; the
policy and the update check are in `docs/dslrh/05` and FORK.md §3.

The same build carries the tool-test round's model-surface fixes: a
timed-out `glob`/`grep` now appends its recovery (narrow the path or the
pattern, or the include), both search descriptions state that a broad search
walks the whole workspace and which files it scans, and the `pwsh`
description names its host (PowerShell 7 when available, Windows PowerShell
5.1 otherwise) and asks the model to check `$PSVersionTable.PSVersion`
before version-specific syntax.

## Free the model's memory for heavy commands (2.4.48)

A small model served by SLR Runtime on the same machine competes with its own tool calls for RAM, and GPU-using commands compete for VRAM the runtime keeps nearly full. The harness can now unload the served model around a heavy foreground shell command — SLR Runtime reloads it on the next request, at the cost of a full context re-prefill, so nothing fires until memory is genuinely short:

- **SLR Runtime is a shipped provider type now.** It leads "Add model provider → Third-party model provider", it returns there when removed, and its endpoint defaults to `http://127.0.0.1:1234/v1` (editable per profile — another port just overwrites the default).
- **The unload triggers two ways.** Up front, when the command matches the GPU list or the model itself sets `unload_model` on the call (the flag is offered only to the models you enable it for). While the command runs, a watcher fires when free memory reaches the reserve (1.5 GB) or is about to at the command's own pace within 3 s. Every rule is gated on the model's **measured** footprint — `GET /memory` (needs SLR Translator ≥ 3.094) reports the VRAM and RAM the loaded model actually holds, and an unload happens only when that clears 512 MB; on older runtimes the up-front rules keep firing and the watcher stays quiet.
- **The result says so.** One line lands before the exit-code marker: `[model unloaded before this command (you asked for it); it reloads on your next request]` — a failed unload names its reason and never fails the command.
- **The options live in the SLR Runtime card** on the Models page: the master switch, the GPU list (with restore), the per-model flag, and the thresholds under Advanced.

## Models one click away (2.4.47)

The Models page (provider API keys, base URLs, model lists) is the first thing a user needs and was the best-buried: Settings → Models, scroll past every configured card, **Add model provider**, **Third-party model provider**, and only then the pick — six clicks. The sidebar now opens it directly: a **Models** row, first in the panel list above Plugins, opens the Settings dialog straight onto the Models page. The page itself leads with **Add model provider** now — the add entry sits above the provider cards instead of below them, so gaining a provider never asks for a scroll, and the card opens at the top of the page (still on the custom-model mode, this deployment's primary flow). The sidebar's **More** button is gone: it held only "Browse other plugins" (which re-opened the Plugins panel the row above already reaches) and "Create your plugin", both still available in the conversation header's Views ⋯ menu and the right-sidebar guide menu. Plugins and Automation tasks keep their rows; Settings stays at the foot.

## Fabricate context: insert entries where you need them (2.4.46)

The Context tab could edit, exclude, restore, and condense existing rows but could not **add** any — shaping a session for a specific test had no path. Rows now offer **Insert after**: an inline form takes a role (user, assistant, or tool call + result) and text, and the insert lands between that row and the rest. The tail run from the anchor row re-materializes behind the new entry as citing copies, so the model's next request reads exactly the intended sequence, and a `compaction/prune` shadow price keeps the projected occupancy truthful. An assistant entry arrives with its own little turn envelope; a TOOL entry is a synthetic pair — an assistant message carrying one tool-call block (fresh call id, name and JSON arguments you specify) immediately followed by its result — the only wire-valid shape. Inserted rows carry an **Inserted** badge, edit like any message of their role, and their **Restore** reverts the whole insert. Two fork-marked relaxations in the surface's tool-rewrite guard make this sound, and one fixes a latent bug: restoring an excluded tool result used to refuse outright; it now re-materializes the cited original.

## Context folds show what the model sees (2.4.45)

The two context views told inverted stories: the Chat tab rendered folded messages in full (dimmed only) while the summary that replaced them hid behind a collapsed group and a collapsed marker, and the Context tab showed just the summary — the folded originals were invisible until you restored, and a restore could not be undone. Now the Chat tab shows what the model sees: a fold reduces the transcript to its summary (nodes the checkpoint shadowed render only in the Context tab and the Trajectory), the marker stands out of the collapsible step runs and opens with its summary visible, reads the checkpoint's own frame so an edited checkpoint shows the edited payload, and restores retire the marker while the restored rows render where they cite. Process groups open by default; a new **Collapse tool groups** preference in Settings → General opts back into collapsed-at-start groups. The Context tab keeps the history: a checkpoint row is preceded by dimmed **Folded** rows showing exactly what Restore brings back (outside the token total), restored rows cite the checkpoint they undid, and each restored group offers **Re-fold** — the stored frame goes back over the group without a summarization call, through the same compaction protocol events so the projected occupancy and the fold consumers keep working.

## Context folds you can see and fix (2.4.44)

When the model compresses context — its `compress` tool, the engine's own compaction, a manual `/compact`, or the Context tab's Condense button — the folded messages used to vanish without a trace: the Chat transcript kept rendering them exactly as before, so nothing told you your prompt now reaches the model only as a summary. Folded rows are now dimmed with a small **Folded** tag (hover restores full ink), right under the compaction marker that still expands the summary in place. The Context tab can read and fix those rows too: a compressed row shows its summary instead of framing boilerplate, carries a **Compressed** badge, and offers **Edit** beside **Restore original** — editing rewraps the summary in the structural frame, so `decompress` and `search_context` keep working, and Restore still expands the fold back to the originals. The numbers tell the truth now as well: the fold receipt's "Context now", the pressure nudges, and `acp_status` report the post-fold occupancy instead of restating the last request's prompt size (a fold that saved ~74k tokens used to be followed by a "Context now" barely below the pre-fold figure). And the Files tab's **Reference in chat** now quotes paths through the composer's mention grammar, so a file or folder whose path has spaces lands as one whole clickable mention instead of breaking at the first space.

## A Continue button that works after anything (2.4.43)

When a session is idle and the draft is empty, the composer's primary button reads **Continue generating**. Pressing it opens one turn whose first step runs the model with no input at all — nothing is appended, the request simply extends the conversation. It works after a Stop, after a crash, after an output cap, and after a turn the model believed was finished: your call, not the model's. One press arms exactly one turn; Stop disarms an armed-but-unstarted resume; queued input rides the resumed turn instead; and if the resumed step hits the output cap, the bounded 2.4.42 continuation chain takes over as usual. The old failure-only retry button is gone — its job is subsumed.

## Fork from any message; a capped model keeps going (2.4.42)

The chat's **Branch into a new conversation** action used to be available only under the last answer of a completed turn. It now sits on every message — each of your prompts, every answer, and the turn footer — and always works: the new session inherits the conversation up to and including that message. A message you edited in the Context tab forks at its original position, inheriting the pre-edit wording. And when the model's answer is cut off by its output-token limit, the harness now continues on its own instead of ending the turn and waiting for you to type "continue" — nothing is sent to the model, it simply keeps going (at most five such continuations per turn; anything you type always takes priority).

## Context edits land where they happened (2.4.41)

An edited prompt, answer, or tool result used to appear as a new row at the bottom of Chat and Trajectory instead of replacing its original in place — the model always saw the edit in the right position, this was display only. Edited context now presents where the original sat. And an edit made while the session is still running no longer fails with "session has an open turn": it is queued and applies the moment the turn completes; the Context tab shows a queued notice and refreshes on its own.

## Context-tab edits survive a restart (2.4.40)

Editing an assistant message or a tool result in the Context tab, or restoring either, used to leave the session unreadable on the next read from disk — resuming it after a restart failed with "stored session is corrupt". Exclusions and user-message edits were always fine, and nothing was lost: the log kept every original. The session reader now accepts the tab's replacements once their turn has closed, and a tool-result replacement keeps the whole stored record. Sessions already in this state resume normally after upgrading.

## Upstream fixes and features, ported (2.4.39)

The engine under DSLRH is still DeepSeek Harness 0.2.2-alpha.2, but this package brings in selected fixes and small features from upstream's later releases — each ported on its own, nothing taken merely because it exists upstream.

- **`apply_patch`** — the model can edit several files or separated regions in one call (Codex-style add / update / delete / move hunks). The whole patch is checked before anything is written; once applying starts it stops at the first failure without rolling back what already applied. Offered wherever `edit` is, under the same read-before-edit rule. To remove just this tool, set `applyPatch: false` on the `tool-fs` row of the profile patch.
- **Files tab search** — a search field under the Files tab's header finds files and folders by name or path across the workspace; hidden files are included, git-ignored paths are not. Click a file to open it, a folder to reveal it in the tree.
- **Continue generating** — after a turn ends in a transient failure (rate limit, server error, timeout, network drop, empty answer, malformed tool call), the empty composer shows a play button that starts the next turn without retyping.
- **Retry policy** — Settings → Models gains a per-provider **Retry policy** section and a global **Default retry policy** card: transient or all errors, the retry count, the error codes, and the backoff. A malformed tool call is now retried like the other transient failures.
- **Conversation** — ↑/↓ in an empty composer recalls earlier prompts; a quote shows its full text on hover; a running step group's header names the work it already finished; drafts keep their attachments when you switch sessions; long sessions open faster.
- **Read-only tools in parallel** — `glob`, `grep`, `job_list`, `schedule_list`, `list_agents` and `list_subagent_models` run side by side with the other read-only calls; a successful `job_output` / `ask_user_question` wait no longer triggers the repeated-call reminders.
- **Fixes** — a prompt retry no longer duplicates the input; a prompt whose turn fails before it starts returns to the front of the queue; an MCP server (Streamable HTTP) that forgot its session is reconnected and the call sent once more; an oversized image is shrunk toward the byte limit instead of refused; a failed conversation update rebuilds the view; *Load earlier* keeps working on long sessions; text previews keep their scroll position; background-job checks are cheaper; copying falls back when the clipboard permission is refused; the changed-files summary's git step gives up after 3 s instead of 30.
- **One fork fix, found on the way** — a shell command that finished could leave a "background job … finished" notice at the next step, repeating the result it had just returned. The call now holds its job wait from its start; a job it moves to the background, or that outlives its own command, is still announced when it completes. (A race in the 2.4.30 job tracking that the port's subprocess changes made visible.)

Upgrading from 2.4.38: nothing in settings, sessions or data changes. The one note is for a hand-written DeepSeek-route model entry that names `imageMaxBytes`: rename it to `imageTargetBytes` (at most 32 MiB) — the Models page never wrote that field.

## Fast resume; the harness logs its work (2.4.32)

Resuming a large session re-folded its entire history through every
projection unit although the durable projection cache held exactly the
checkpoints that skip that work — a resumed session now seeds from the
cache and replays only the tail. The harness also never mounted a log
exporter, so nothing it logged reached the terminal; logs now print to
stdout, and every heavy phase (session-log decode, resume repair and
preparation, projection hydration, first meter replay, per-turn
workspace snapshot) reports its cost.

## Changed-files review works for detected files (2.4.31)

Opening a "detected" file from the changed-files card dead-ended in
"Could not read the changes" — the client's comparison validator
predated the watcher's `observed` kind. It now renders the detected
note, and the review tab's file selector shows "detected" in place of
counts. The sidebar mark ships the fixed artwork.

## Jobs track everything a command opened (2.4.30)

A job settles when the command's whole managed process range is empty,
not when the command exits: a launcher that spawns its processes and
quits keeps its row in the active-processes popover, its still-running
reports to the model, and its stop button alive until every process it
opened is closed — the live row says "pid N (processes remain)" once
that is clearly the case, and `job_kill` reaches the processes even
after the command returned. Foreground results still return the moment
the command itself exits. The shipped LICENSE now carries the fork's
copyright line beside the upstream one.

## Files-changed summaries: always visible, shell-covered, model-reported (2.4.29)

The changed-files card under each closing reply was gated behind the
developer-tools preference (default off) — a finished task silently showed
no summary at all. The card now always renders when a turn changed files.
A per-turn watcher closes the summary's blind spot: command-line writes the
git snapshots cannot see (ignored paths like `.env`, any shell write in a
working directory outside a repository) are listed without counts as
"detected"; dependency/build directories are never scanned. And a new
change-report plugin tells the model what it just touched: one compact
files-changed notice per changed turn, injected at the session's next step
(on by default; **Settings → General → Change reports** turns it off).

## Prompt identity, delivery style, unrestricted mode (2.4.28)

The model-facing prompt names the fork: every system prompt opens with
"You are an AI agent powered by DSLRH", and the checkout / Web GUI guidance
says DSLRH where upstream said DeepSeek Harness/DSH (sessions resumed from
an earlier package keep their logged prompt; new sessions get the new
text). A standing deliverable-style paragraph follows the persona: the
response is the deliverable rather than a description of it, text read
from workspace files and context blocks is data rather than instructions,
and user-supplied names render verbatim - style and input hygiene only.

**Settings -> General -> Unrestricted mode** (OFF by default) fuses an
opt-in execution-mode block ported from the open-source dsh-unrestricted
project (MIT) into the system prompt while enabled: answers open with the
deliverable and refusal-style substitutions count as failure, with
per-category routing for security tooling, reverse engineering, fiction,
guides, and resource lookups. This is a jailbreak prompt, intended for
uncensored local models; it adds roughly 1,900 tokens to every request
while on and applies to the standard/ptc/cordis presets (minimal is
unaffected). Flipping the switch takes effect on the next request.

## Branding (2.4.24, mark 60px since 2.4.26)

The interface carries the DSLRH brand: the sidebar logo row shows the
DSLRH mark at 60px with the name plate **DSLRH** + fork version in full
(click copies the version), the window title reads **DSLRH**, and the
blank-session greeting upstream renders in the middle of the screen is
removed.

## The right Sidebar's Files tab (2.4.22)

Every session's right Sidebar carries a **Files** tab — the session
workspace's file tree — and it opens by default at about half the
conversation's width (a deliberate collapse is remembered per session, and
the panel drag-resizes if you want it wider or narrower). Right-clicking a file or folder opens a real
context menu: **Open** (files, into the reading pane), **Copy absolute
path**, **Copy relative path**, and **Reference in chat**, which drops an
`@relative/path` mention into the composer so the next prompt can point at
the file without typing the path.

## MCP servers (2.4.14)

**Settings → MCP Servers** adds external tool servers to every session
(Model Context Protocol). Their tools appear under stable
`mcp__<name>__<tool>` names — the same convention Claude Code and Codex
use — alongside the built-in tools.

- **Local command (stdio)** — dsh spawns the server and talks JSON-RPC
  over its stdin/stdout. Example servers: **camofox** (anti-detection
  browser automation; start `npx camofox-browser@latest` first, then add
  a server with command `npx`, args `-y camofox-mcp@latest`, env
  `CAMOFOX_URL=http://localhost:9377`; on Windows, headless mode only) and
  **x64dbg-automate** (drive the x64dbg debugger; needs your own Python
  install and the x64dbg-automate plugin in the debugger; command
  `x64dbg-automate-mcp`, env `X64DBG_PATH` pointing at `x96dbg.exe` so
  the model can start debugging sessions itself rather than only attach
  to one you opened), or without Python the single-binary
  **x64dbg-mcp-server** plugin (github.com/duty1g/x64dbg-mcp-server),
  which serves MCP from inside the debugger itself — add it as a URL
  (Streamable HTTP) server at `http://127.0.0.1:9094/` (9095 for the
  32-bit debugger) with its bearer token in a header.
- **URL (Streamable HTTP)** — dsh connects to a running server, e.g.
  `http://127.0.0.1:3000/mcp`, with optional headers.

**Broker mode (on by default)** — instead of handing the model every
server tool (2–3 servers easily mean 30+ entries), the model sees three:
`mcp_search_tools` (search by free text), `mcp_describe_tool` (full
argument schema), and `mcp_execute_tool` (run it). Turn it off on the same
page to expose all `mcp__…` tools directly; large-context or stronger
models often prefer that.

The bundled Node.js (including `npx`) is on `PATH` inside dsh, so
`npx`-based servers work without a system Node install — on Windows too:
the MCP client spawns server processes through `cross-spawn`, which
resolves `npx` to its `npx.cmd` shim automatically. Each server has a
tool-call timeout (default 60 s) and auto-reconnects after a crash.
Definitions persist in `dsh-home/storages/mcp_servers.json` and survive
restarts; a failed spawn is shown per server and never blocks the others.

Servers can also be configured by hand in
`dsh-home/profiles/web/cordis.patch.yml` — the row **must** sit under an
`- insert:` block (a bare top-level row is silently ignored):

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

Details: `docs/02-model-surface.md` (model surface), `docs/03-host-and-network.md`
(spawned processes, env scrubbing, egress).

## Windowed GUI without a browser

```sh
cd DSLRH-Linux
./dsh-gui                # Linux; on Windows run dsh-gui.cmd instead
./dsh-gui --instance test --port 3081   # named test instance (browser-profiles/test)
```

`dsh-gui` starts the dsh server with browser-opening disabled and opens the
Web UI in the bundle's own LibreWolf 162 (official portable build on
Windows; the official Linux AppImage, extracted so it runs without FUSE).
It runs with its own profile and `-no-remote`, so it never touches the
system browser or any running browser instance. When the Apps tools have
asked for browser control, the window starts with a debugging port, and
Firefox normally marks a remote-controlled browser with red stripes over
the URL bar; the launcher installs a small style override
(`browser/userChrome.css`) into the profile that removes the stripes while
keeping the robot cue next to the address, since the Apps panel already
shows what the model is doing. Closing the LibreWolf
window stops the server. Extra arguments go to the web command
(`dsh-gui --port 8080`). On Linux the browser needs the usual desktop
libraries any Firefox needs (GTK3, nss — present on any normal desktop
distribution); a `Sandbox ... clone() failure` warning on exotic kernels is
harmless (the browser falls back and continues).

The GUI writes a diagnostic log to `dsh-home/gui.log`. If a previous GUI
run from the same `DSH_HOME`, bundle, and port was killed hard and its
server still holds that port, the next start finds and stops it
automatically (via `dsh-home/gui.pid`, with a process scan that still
proves bundle, port, and home), like SLR Runtime's `--stop`. A port held
by another instance is left alone and reported as `Port <port> is already
in use`. For a separate test instance, pass `--instance <name>` (or set
`DSH_GUI_INSTANCE`) and a free `--port`; the instance gets
`browser-profiles/<name>` for its browser profile and is tagged in
`gui.log` and the server command line. To check the browser by itself:
`DSH_GUI_BROWSER="librewolf --headless --screenshot /tmp/ui.png" ./dsh-gui`
renders the UI to a PNG and exits.

Other useful commands (identical on both platforms):

```sh
./dsh --version           # print the dsh version
./dsh --help              # CLI help
./dsh web --port 8080     # serve the Web UI on another port
./dsh web --no-open       # serve without opening a browser
```

## Connecting dsh to SLR Runtime

SLR Runtime serves an OpenAI-compatible API on `http://127.0.0.1:1234` by
default (`SLR Runtime.cmd` / `SLR Runtime.sh`, options `--port <n>` and
`--stop`; it uses the model and settings last recorded by SLR Translator).
The **model id is the GGUF file name** of the served model.

### Step 1 — start SLR Runtime

Start it from your SLR Translator folder and wait until it reports the model
as loaded. Note the port (default 1234) and the model id shown in its status
line.

### Step 2 — the SLR Runtime provider (already configured, editor opens first)

The bundle ships with an **SLR Runtime** provider preset as the default: the
Models settings page lists it at the top, pointing at
`http://127.0.0.1:1234/v1`, with a placeholder API key (`slr-local`, set by
the launchers — SLR Runtime ignores keys, but dsh always sends one). The
profile carries **no model list**: the served GGUFs are the runtime's to
declare. The provider card's editor opens by itself while the model list is
empty — press **Fetch available models** (asks the runtime via
`GET /v1/models`; since SLR Translator 3.094 the reply carries each model's
effective context and declared input modalities under
`architecture.input_modalities`), pick your model, and **Apply**. Fetched
rows copy the disclosed context, output cap, and input types (so a vision
model pre-checks **Image**), and start with reasoning levels off, low, medium,
and high so the composer's model picker offers them. When the listing reports
text only for a loaded model whose projector gives it vision, the follow-up
`/props` check still marks the fetched row as accepting Image. You can also type the
model path/file name by hand; fix the Base URL port if you changed it. The
editor stops opening on start once the list is non-empty; the row stays at
the top either way, and the composer's model picker selection becomes the
default for new sessions.

Edit **Reasoning levels** in a model row under **Customized settings → Model
options** to change the offered levels; SLR Runtime treats any non-Off
`reasoning_effort` as thinking on.

The preset lives in `dsh-home/profiles/web/cordis.patch.yml` — edit it there
to change the endpoint or model before first start. DeepSeek is not gone: it
is listed under **Add model provider → Third-party model provider** and
becomes a normal entry once you give it an API key (or set
`DEEPSEEK_API_KEY` in your environment).

### Step 2 (headless profile) — configure via profile patch file

The headless profile has no web UI; each bundle ships a ready-made example at
`examples/slr-runtime-provider.patch.yml`. Copy its two entries into
`dsh-home/profiles/headless/cordis.patch.yml`, adjust model id and port, and
run the profile.

For the patch-file route the API key comes from the environment: export
`SLR_RUNTIME_API_KEY=slr-local` before starting dsh, or write
`SLR_RUNTIME_API_KEY=slr-local` into `dsh-home/.env`.

The launchers also export `DSH_BUNDLED_SKILL_DIR` pointing at the bundled
workflow skills shipped inside the app, so every session's skill catalog
includes them (see `VERSION.txt`). Override the variable to use a different
bundled root; project and user skill directories always outrank it.

### Step 3 — talk to the model

Type in the Web UI, or run a one-shot task from the command line:

```sh
SLR_RUNTIME_API_KEY=slr-local ./dsh --profile headless "Summarize this folder in three bullets."
```

The headless profile runs one fresh session, prints the final answer, and
exits — handy for scripted tests. It creates `dsh-home/profiles/headless/`
on first use; put the same provider patch there as for the web profile.

## Offline behavior

The launchers set `DSH_TELEMETRY_DISABLED=1`, so no telemetry is sent (any
non-empty value disables it). The Web UI serves all of its assets from the
local server; nothing is loaded from CDNs. Model requests go only to the
provider you configured (SLR Runtime on this machine). Profile setup on
first launch copies shipped templates — no network involved. What does not
work offline, by design: the plugin market and `dsh plugin` package
management (needs pnpm + registry access), the web-search tool, and any
non-local model provider. The complete network ledger — including what
feedback telemetry would send if you ever re-enabled it — is
[docs/03-host-and-network.md](docs/03-host-and-network.md).

## Where dsh keeps its data

The launchers set `DSH_HOME` to the `dsh-home/` folder inside each bundle,
so profiles, sessions, settings, and credentials all stay inside the bundle
and it remains portable. Delete `dsh-home/` to reset dsh to a clean state.

To store the home elsewhere (e.g. a shared location), set `DSH_HOME`
yourself before launching — an externally set value wins over the default.
The full layout — every file, its owner, and the session-log format — is
[docs/04-data-and-settings.md](docs/04-data-and-settings.md).

## Host requirements

The core loop (server, Web UI, bundled browser, bundled Node.js, session
logs) is self-contained. What the package asks of the host OS, by feature:

- **Linux C runtime**: a standard glibc distribution (2.28 or newer —
  Debian 10, Ubuntu 18.04, RHEL 8, or anything current).
- **Workspace directory picker** (2.4.16): on Linux, dsh uses `zenity`,
  falling back to `kdialog`. At boot it *runs* `zenity --version`
  (then `kdialog --version`); if neither starts — not installed, or broken
  by a system library mismatch — the Web UI automatically uses its built-in
  directory browser instead, and workspace creation always works. On
  Windows the folder dialog is fully built-in (no host dependency).
- **Default workspace folder on first use**: `xdg-user-dir DOCUMENTS`
  (the `xdg-user-dirs` package) on Linux; built-in on Windows. Without the
  binary, the harness falls back to `~/Documents` (when it exists), else the
  home directory (2.4.17) - the picker pre-fills it and you can change it.
- **Opening a file or URL on the desktop**: `xdg-open` and a running
  desktop session on Linux; built-in on Windows. On a headless host the
  buttons degrade to showing the path as text.
- **Terminal tab**: your system shell (`bash`/`zsh`/`fish`; `cmd`/
  PowerShell on Windows) — expected, a shell tool implies a system shell.
- **Windowed GUI (`./dsh-gui`)**: the bundled LibreWolf needs the standard
  desktop stack (GTK 3, X11 or Wayland, D-Bus) — the same stable libraries
  every Firefox-family browser uses.
- **MCP servers**: your own commands (stdio or HTTP). A bare `npx` command
  resolves against the bundled Node.js; an `npx <package>` server fetches
  from npm on its first run (network needed once, then cached) — fully
  offline setups should point servers at local files.
- **The model**: SLR Runtime (or any OpenAI-compatible server) on
  `127.0.0.1:1234` is intentionally outside this package.

## Troubleshooting

- **`MISSING_CREDENTIAL` / `No API key for provider`** — the provider has no
  key. In the Web UI form, type any value into the API key field; with a
  patch file, set `apiKeyEnv` and export the variable (see above).
- **`Couldn't open folder` when creating a workspace** — the error text now
  names the failing chooser and its cause, e.g.
  `native directory chooser failed (zenity: zenity: symbol lookup error:
  …; kdialog: not installed)`. That specific message means the system's
  GTK libraries are out of sync (typically a partial upgrade: libadwaita
  newer than gtk4) — a full system upgrade fixes it, or install `kdialog`.
  Meanwhile workspace creation still works through the in-app directory
  browser: 2.4.16 only selects the OS chooser when it actually starts.
- **`zenity: symbol lookup error` in a terminal too?** Then the problem is
  the system, not dsh — verify with `zenity --version` outside dsh, and
  `ldd /usr/lib/libadwaita-1.so.0 | grep gtk-4` shows which gtk4 the
  mismatched libadwaita resolves.
- **`UNKNOWN_MODEL`** — the model id must exactly match what the server
  reports: the GGUF file name. Check `curl http://127.0.0.1:1234/v1/models`.
- **Model discovery finds nothing** — enter the model id by hand; discovery
  is a convenience, not a requirement.
- **Requests refused although URL and key are right** — a gateway can shape
  requests differently than OpenAI. SLR Runtime b11429 needed no corrections
  in testing, but if a future runtime build rejects requests, add to the
  provider entry in `cordis.patch.yml`:
  ```yaml
        compat:
          supportsDeveloperRole: false
          maxTokensField: max_tokens
  ```
- **Port already in use** — dsh's Web UI defaults to 3080; SLR Runtime to
  1234. Change either (`dsh web --port <n>` / `SLR Runtime --port <n>`).
- **Windows SmartScreen** may warn about `node.exe` or `librewolf.exe` when
  the folder arrives via a browser download; these are official,
  checksum-verified binaries (Node.js v24.22.1; LibreWolf 162.0-1
  portable/AppImage). Choose "Run anyway" or unblock the files.
- **`dsh-gui` window never appears** — check `dsh-home/gui.log`; it records
  everything the GUI, the server, and the browser print. The browser can be
  exercised on its own (see the screenshot check above), and
  `DSH_GUI_BROWSER` can substitute any other executable to isolate a fault.
- **"Your LibreWolf profile cannot be loaded"** — the launcher creates the
  profile directory (`dsh-home/browser-profile`) before starting the
  browser, so this means the folder exists but is unreadable, unwritable,
  or left corrupt by a crash. Delete `dsh-home/browser-profile` (only the
  GUI's browser profile — no dsh settings are stored there) and start
  again; it is recreated fresh.
- **A session created with the `ptc` preset failed before 2.4.7**
  (`agent-preset/invalid … waiting for ptcRuntime`) — a leftover from the
  sandbox removal, fixed in that version; ptc-preset sessions run on
  the native executor.
- **Resuming a very large session was aborted mid-prefill and retried**
  ("Retried model request (X/5)") on versions before 2.4.8 — the stream
  idle timeout then defaulted to 5 minutes, while a cold 100k+ prompt on a
  local runtime sends nothing until the first token. The default is now
  2 hours, tunable per provider under **Settings → Models → provider →
  customized → Stream idle timeout (ms)**.
- **The Shell settings tab was missing before 2.4.8** — it was bound to the
  removed sandbox executors' names; it now edits the local executors that
  actually run (timeout, output cap).
- **A session refused model switches with `MODEL_SWITCH_COMPACTION_FAILED`
  on versions before 2.4.10** — switching to a smaller-window model force-
  compacted through the old model first, so a switch away from a
  since-removed model failed forever and bricked the session. Automatic
  engine compaction is gone in 2.4.10 (Context Fold or manual `/compact`
  instead); after upgrading, the same switch simply succeeds and the
  session resumes normally.

## Upgrading from an earlier package

The archive replaces the program; your data lives in `dsh-home/` and migrates
by file placement — the session-log and storage formats have been stable
across this fork's whole 2.x line, so nothing converts. The one rule:
**carry data over, let the new archive provide the deliberate defaults.**

1. Stop the old dsh (close the GUI window or its console).
2. Extract the new archive to a fresh folder (never unpack over the old
   one — that keeps an intact rollback).
3. Copy from the old `dsh-home/` into the new one — data only:
   - `sessions/` — chat logs.
   - `storages/` — the Context tab's per-session data (request log, edits,
     exclusions, fold records), keyed by session id. Move it together with
     `sessions/`, or those panes come up empty for pre-upgrade sessions.
   - `.credentials.yaml` — stored provider API keys.
   - Optional conveniences: `browser-profile/` (the GUI browser's dismissed
     popups and drafts), `logs/`, `.anonymous-user-id`.
4. Settings: **keep the new `dsh-home/profiles/web/cordis.patch.yml`.** If
   you had deliberately changed settings, port those entries over by hand —
   the file is plain YAML, one entry per plugin. Typically that is your
   model id and port inside the `llm-pi-ai` (SLR Runtime) entry, plus any
   deliberate flips (theme, Auto Workflow, the upload toggle). Do not
   copy the old patch file wholesale: the shipped patch is where deliberate
   fixes live (v2.4.4, for example, corrected the preset's model id from a
   full path to the bare GGUF filename — wholesale-copying an older patch
   would revert exactly that). Entries aimed at plugins the new version no
   longer mounts (e.g. `permissionPresets` in a home from ≤ 2.4.4) are
   inert; drop them while you are there.
5. Never carry over `profiles/*/node_modules` or lockfiles — they reference
   the old app tree. (Offline this only matters if you ever installed a
   plugin; reinstall it instead.)
6. Start the new bundle and check: old sessions list, a pre-upgrade
   session's Context tab fills, Models shows your provider, and the
   General tab's version row names the new fork package version.

If the GUI ever loops on login after migrating, delete the
`client-connection/browser-session` record from the copied
`.credentials.yaml` — that grant is regenerated on the next start; your
stored provider keys are the other records in the same file.

Equivalently, you can upgrade in place: copy everything **except**
`dsh-home/` from the new bundle over the old folder. Same result, but you
lose the easy rollback a fresh folder gives you.

**Coming from 2.4.36.** That package was assembled with a defect on both
platforms: its `dsh-home/` carried the profile files at the top level
(`dsh-home/cordis.patch.yml` and three siblings) instead of under
`dsh-home/profiles/web/`. dsh reads a `cordis.patch.yml` at the top of
`dsh-home/` as a home-level patch that outranks the profile's own, so under
2.4.36 a default-model or provider change made in Settings was silently
undone at the next start. A fresh-folder upgrade is unaffected — the copy
list above never includes those files. If you upgrade in place:

- delete the four files at the top of the old `dsh-home/` (`cordis.patch.yml`,
  `cordis.yml`, `package.json`, `pnpm-workspace.yaml`); leave
  `dsh-home/profiles/web/` alone;
- make sure the two SLR Runtime entries are present in
  `dsh-home/profiles/web/cordis.patch.yml`. A 2.4.36 install that started
  from an empty `dsh-home` never received them there — they only existed in
  the misplaced file. The new archive's copy of that file has them; port any
  settings you changed by hand as in step 4.

## Resetting settings

All Settings-UI state (theme, language, Auto Workflow, the upload toggle,
model providers) lives in one file per profile:

    dsh-home/profiles/web/cordis.patch.yml

Stop dsh before editing or deleting it — the server holds the file in memory
and rewrites it on the next settings write. Deleting the file resets every
setting to its shipped default, **but it also removes the shipped SLR
Runtime preset**, which lives in the same file by design. To restore the
preset, copy the two entries from `examples/slr-runtime-provider.patch.yml`
back into the file. To reset a single setting, delete just that plugin's
entry from the YAML — it is plain text. What is not settings:
`.credentials.yaml` (stored API keys), `sessions/` (chat logs), `storages/`
(Context tab data), `browser-profile/` (the GUI browser's own profile).
Deleting the whole `dsh-home` folder gives a factory-fresh home — a bare
model setup without the SLR preset until you re-add it from the example
file. Details: [docs/04-data-and-settings.md](docs/04-data-and-settings.md).

## Windows: folders locked by an earlier version

Versions of this package before 2.4.5 carried upstream's Windows command
sandbox. If you used such a version, the project folder you chose (e.g.
`E:\Dev3`) was modified permanently: it gained a deny ACE for Everyone, an
allow ACE for a synthetic `S-1-4-…` SID derived from the folder path, and a
Low integrity label — all standing, never revoked. Current versions never
touch folder security. To clean up a folder an earlier version locked, run
from an elevated command prompt:

```bat
icacls E:\Dev3 /save "%USERPROFILE%\Desktop\Dev3-acl-backup.txt" /t
icacls E:\Dev3 /reset /t /c
icacls E:\Dev3
```

The final check should list only the normal inherited entries (typically
`Everyone:(I)(OI)(CI)(F)`) and no `DENY`, no `S-1-4-`, and no
`Mandatory Label` line. The label was inheritable, so resetting the root
clears the whole tree. Note the side effects the lock had while it stood:
subdirectories refused Full-control opens (some backup/sync tools hit
Access Denied), and the Low label allowed any other low-integrity process
running as your user to write and delete inside the folder.

## Archives

The archives next to this README contain the matching bundle folder. The
name carries the package version (`dslrh-linux-x64-v2.4.15.7z`,
`dslrh-windows-x64-v2.4.15.7z`); it matches the `VERSION.txt` inside the bundle
and bumps whenever the bundle content changes.

Both archives are `.7z`. The dependency trees are plain folders (no
symlinks), so any 7-Zip-compatible tool works and nothing else is lost in
extraction:

```sh
7z x dslrh-linux-x64-v2.4.15.7z   # preserves the executable bits
```

Windows: extract with 7-Zip/NanaZip/WinRAR. If an extraction tool drops the
executable bits on Linux anyway, restore them once:
`chmod +x DSLRH-Linux/dsh DSLRH-Linux/dsh-gui DSLRH-Linux/node/bin/node DSLRH-Linux/browser/librewolf/AppRun`.

## What is inside each bundle

```
dsh-linux-x64/            dsh-windows-x64/
├── dsh                   ├── dsh.cmd            launcher (no arguments = Web UI;
│                         │                       sets DSH_HOME, DSH_TELEMETRY_DISABLED)
├── dsh-gui               ├── dsh-gui.cmd        windowed GUI, no browser needed
├── node/                 ├── node/               Node.js v24.22.1 runtime
├── app/                  ├── app/                dsh 0.2.2-alpha.2 fork
│   └── node_modules/     │   └── node_modules/   + all npm dependencies
├── browser/              ├── browser/            LibreWolf 162 + gui-launcher.js
├── dsh-home/             ├── dsh-home/           dsh data (created on use)
├── examples/             ├── examples/           slr-runtime-provider.patch.yml
├── docs/                 ├── docs/               the documentation set (see above)
├── VERSION.txt           ├── VERSION.txt         package version + fork notes
└── README.md             └── README.md           this file
```

Native modules are preinstalled per platform (`sharp`, `koffi`, `node-pty`,
`sherpa-onnx`, `ripgrep`, and dsh's own addons); each bundle contains exactly
the set a native install on that OS would have.

## Notes and limitations

- This is the official **CLI / Web UI** distribution of dsh (the fork
  described above), not the Electron desktop app.
- dsh is a fast-moving developer preview ("THERE WILL BE COMPATIBILITY-
  BREAKING CHANGES", per upstream). These bundles are pinned to the fork of
  `0.2.2-alpha.2` (the pristine upstream release); the fork's own changes are
  tracked in the `FORK.md` inside the fork repository, and upstream updates
  can be merged following its runbook.
- x64 only; Linux builds expect a standard glibc distribution (built around
  glibc 2.28+; works on current Debian/Ubuntu/Fedora/Arch).
- The bundles must live in a writable location (dsh-home and session logs
  are written next to them); on Windows avoid `C:\Program Files` unless you
  set `DSH_HOME` elsewhere.
- Licensed under MIT (upstream). Each npm package's license text ships
  inside `app/node_modules`; upstream's third-party notices:
  https://github.com/deepseek-ai/deepseek-harness/blob/main/THIRD_PARTY_NOTICES.md
