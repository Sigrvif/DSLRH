# 04 — Data, settings, and configuration

`DSH_HOME` (the bundle's `dsh-home/` by default; an exported value wins) holds everything. Delete it for a factory reset — you lose sessions, settings, and stored keys.

## Layout

| Path | What lives there |
|---|---|
| `profiles/web/` | The web profile: `package.json` (bundle list), `cordis.patch.yml` (**all Settings-UI state** + the shipped SLR preset), pnpm workspace files; `node_modules` only if you installed plugins |
| `sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd` | Append-only session logs, one per session, grouped by working-directory slug |
| `storages/<domain>.json` | Key-value domains (below): the whole domain as one document. A domain declared `per-record` is a directory instead — `storages/<domain>/<table>/<key>.json` plus `global.json` (only the session projection cache ships that way) |
| `.credentials.yaml` | Stored API keys + the browser-session grant (0600, atomic writes) |
| `.anonymous-user-id` | Random UUID used only if telemetry is ever enabled |
| `attachments/v1/`, `cache/attachments/` | Content-addressed image/file bytes referenced from sessions |
| `browser-profile/` | The default GUI browser's own profile — dismissed popups, drafts; **no dsh settings** |
| `browser-profiles/<instance>/` | The named `dsh-gui --instance <instance>` browser profile (same contents as `browser-profile/`) |
| `gui.log`, `gui.pid` | GUI diagnostics; pid used to stop a stale server holding the port |
| `.env` | Optional user-level env layer (keys etc.; cannot set `DSH_*`/`PATH`/proxy vars) |

KV domains under `storages/`: `session_projcache` (session-listing checkpoints), `workspace`, `schedule` (persistent reminders), `context_editor` (the Context tab's request log + edits/exclusions/overrides, keyed by session id — migrate it together with `sessions/`), and `mcp_servers` (2.4.14: the MCP Servers settings page's server definitions — each record is one server: name, transport, command/args/env or URL/headers, enabled flag).

## Session logs

Format v4: zstd-compressed JSONL; first record is a header (id, creation time, cwd, parent session, preset). Read one with `zstd -dc session.v4.jsonl.zstd`. Everything model-visible is reconstructable from the log — that is an upstream invariant ("model-visible ⟺ logged"), and the Context tab's request log is derived from the same stream. `/export` in the UI packages a session as ZIP + Markdown. The format has been stable across the fork's whole 2.x line.

## Settings

One file: `dsh-home/profiles/web/cordis.patch.yml` (plain YAML, one entry per plugin; stop dsh before hand-editing — it rewrites the file on the next settings change). Deleting a plugin's entry resets that plugin to default; deleting the file also removes the shipped SLR preset (restorable from `examples/slr-runtime-provider.patch.yml`).

Main namespaces the UI writes:

| Namespace | Controls |
|---|---|
| `llm-pi-ai` | Custom model providers (the SLR Runtime preset): base URL, key env, model catalog, compat flags, stream idle timeout (editable per provider in the Models page's customized section), retry policy (2.4.39: mode — transient or all errors —, retry count, error codes, backoff)  The SLR Runtime is a shipped provider type (2.4.48): it stays in the third-party picker when unconfigured, and its endpoint default (`http://127.0.0.1:1234/v1`) stays editable |
| `llm` | Global **Default retry policy** for every provider that sets no policy of its own (2.4.76), edited in the Models page card; volatile, applied to later calls without restarting |
| `agent-default-model` | Provider/model for new sessions |
| `auxiliary-model` | Shared auxiliary model and reasoning effort for tasks that follow the auxiliary default, plus the Automatic candidate order (`deepseek-account`/`deepseek-official` DeepSeek Flash by default); edited in the **Auxiliary models** section of Settings → Models |
| `auxiliary-model-session-title`, `auxiliary-model-translation`, `auxiliary-model-auto-review` | Per-task model and reasoning overrides (`auxiliary` default, `primary`, or a fixed provider/model) with an optional effort; the same rows are editable from the Models page |
| `llm-deepseek*` | DeepSeek route (base URL, thinking, models) |
| `web`, `web-search-deepseek`, `web-deepseek-api` | Web search/fetch providers and their keys |
| `bash-local`/`pwsh-local` | Shell timeout, cwd, output caps (the Shell tab under Built-in plugins — restored in 2.4.8, it had bound the removed sandbox executors' names) |
| `agent-loop` | Parallel tool-call cap |
| `subagent-model-selection-settings` | Allowed child models |
| `session-log-deepseek` | Session-log upload (default **off**) |
| `superpowers-bootstrap` | Auto Workflow toggle |
| `unrestricted-mode` | Unrestricted mode toggle (default **off**) |
| `change-report` | Change reports toggle — per-turn files-changed notices to the model (default **on**) |
| `slr-unload` (2.4.48) | The model-unload plugin: master switch, the GPU-command list, the per-model "offer the unload flag" list, and the watcher thresholds (reserve 1536 MB, horizon 3000 ms; Advanced), plus the measured-gain floor (`minGainMb` 512 — patch-only, like `minGrowthMb`). Edited in the SLR Runtime card on the Models page; all volatile |
| `app-runner` (fork addition) | The app tools: master switch, the per-model offer list (`models`), the element cap (`maxElements` 10–2000, default 400), and the Linux desktop's shape — `screen` (`1280x800`), `compositor` (`bundled` or `installed`), `compositorPath` (empty = the archive's `compositor-runtime/`), `gpuDevice` (empty = the machine's default render node), and the web side — `browser` (`bundled` or `off`; off removes the page driver and stops asking the launcher for a debugging port). All volatile; the drivers read them when a desktop starts |
| `ui-theme`, `locale`, `ui-chat`, … | Appearance and behavior preferences |
| `agent-preset-registry` | Default agent preset |

Most fields are *volatile*: edits apply live without a restart.

One switch is hand-edit only: the `tool-fs` row's `applyPatch` (2.4.39). It has no default of its own — an unset value follows `edit` — so `applyPatch: false` on that row removes `apply_patch` while `edit` stays.

## Credentials

`.credentials.yaml` holds stored keys (written by the Models page; never materialized into the process environment) and the `client-connection/browser-session` signing grant, which is auto-regenerated if missing — deleting just that record fixes login loops after migrations. Resolution order for a key reference: this file → inherited env → project `.env` → `$DSH_HOME/.env`.

## Environment variables

| Variable | Meaning (default) |
|---|---|
| `DSH_HOME` | Data root (bundle's `dsh-home/`) |
| `DSH_TELEMETRY_DISABLED` | Any non-empty value disables feedback telemetry (launchers set `1`) |
| `DSH_TELEMETRY_MODE` / `DSH_TELEMETRY_OTLP_URL` | Telemetry mode/endpoint, if ever enabled (`FEEDBACK_ONLY` / DeepSeek collector) |
| `DSH_PERMISSION_MODE` | Sandbox-policy mode; fork default `danger-full-access` — commands always run unconfined regardless |
| `DSH_BUNDLED_SKILL_DIR` | Bundled skills root (set by launchers) |
| `DSH_AGENTS_HOME` | Shared agent config root (`~/.agents`) |
| `SLR_RUNTIME_API_KEY` | Placeholder key for the SLR preset (`slr-local`, set by launchers) |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | Official DeepSeek route + search, if used |
| `DSH_GUI_BROWSER` | Substitute browser executable for the GUI (testing) |
| `DSH_GUI_INSTANCE` | Named GUI instance fallback for `--instance <name>` (sets `browser-profiles/<name>` and tags the server command line) |
| `DSH_NETWORK_FAMILY_ATTEMPT_TIMEOUT_MS` | Per-address Happy Eyeballs TCP connect timeout in milliseconds (default `1000`; integer `10`–`2147483647`; launching environment only, restart required). Node's upstream default is 250 ms, which can reject every address on a high-latency VPN/proxy route before its TCP connection completes (2.4.80) |
| `HTTP(S)_PROXY` / `NO_PROXY` / `ALL_PROXY` | Standard proxy env, honored for all outbound requests |

Exported **into** agent shells: `DSH_HOME`, `DSH_SHELL`, `DSH_SESSION_ID`, `DSH_PROFILE`, `DSH_PROFILE_DIR`, `DSH_WEB_URL` (secret-looking names are scrubbed out).

## CLI

```sh
./dsh                      # web UI, system browser
./dsh web --no-open        # no browser
./dsh web --port 8080 --host <ip> --trusted-host <name>
./dsh-gui                  # web UI in the bundled LibreWolf
./dsh-gui --port 3081 --instance test   # separate test instance: own browser profile, same home
./dsh --profile headless "task…"   # one-shot session, prints answer, exits
./dsh plugin --profile web add …   # pnpm passthrough (needs network)
./dsh --version / --help / --dump-config
```

`--profile` picks/creates a profile under `$DSH_HOME/profiles`; `--patch` adds an overlay patch; first unrecognized token goes to the app command.

`dsh-gui --instance <name>` (1–32 letters, digits, dot, dash, or underscore) is launcher-only and stripped before dsh sees the arguments. It selects `browser-profiles/<name>` and tags both `gui.log` and the server's Node `--title`/command line with `[dslrh home=<DSH_HOME> instance=<name>]`; use a free `--port` and a separate `DSH_HOME` (or at least the named profile) for test instances. A `dsh-gui` start only stops a stale server whose command line matches this bundle, target port, and `DSH_HOME`; a port held by another instance makes the launch fail with `Port <port> is already in use` instead of stopping that instance.
