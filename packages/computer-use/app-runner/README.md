---
description: "The app tools: the model starts, reads, and drives programs and web pages off the user's screen and without taking focus, and the user follows and steps in from the Apps panel."
kind: "package-reference"
---

# @deepseek-ai/dsh-app-runner

## Summary

Start, read, and drive programs and web pages without taking focus: `app_start`, `app_look`, `app_click`, `app_type`, `app_key`, `app_go`, and `app_stop`, with one tool-scoped guidance paragraph and vision-aware empty-tree notes. Each action returns fresh state as a numbered element list; nothing raises a window, switches a tab, or moves the keyboard. Bringing a target forward is the user's. A driver for the target kind is required, chosen in `src/drivers.ts`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the host plugin (`@deepseek-ai/dsh-app-runner`) at the host plane for the runner and the panel remote, and mount the preset-scoped tool half (`@deepseek-ai/dsh-app-runner/tools`) in each preset that should offer the seven tools; the minimal preset omits it and keeps its persona-only roster. The tool half needs `ctx.tools`, `ctx.llm`, `ctx.systemPrompt`, and the host `appRunner` service, registers the tool-scoped model guidance, and stores screenshots when an attachment store is mounted.

This package is the core every platform shares: the tools, the runner that owns each session's targets and keeps operations in order, the observation text, and the panel remote. How programs actually run is a driver, and a build adds its drivers in `src/drivers.ts`. On Linux this build ships the driver: the first `app_start` of a session starts a **private desktop** for that session — a hidden compositor on the machine's graphics drivers, with its own D-Bus session and accessibility buses — and every program runs there. Each target waits on its own workspace, so a `.sh` launcher or wrapper that spawns the real GUI as a child is found there too, and stopping a target closes the launched process tree. On Windows this build ships the other driver: each program runs as a **real window on the user's desktop, at the bottom of the stack**, flagged `WS_EX_NOACTIVATE` so it can never be activated — not even by clicking it. A small helper, compiled once by the machine's own `csc.exe` from the C# source this package ships (nothing is downloaded), reads programs over UI Automation, posts input to their windows, and captures them with `PrintWindow`; the only route to the foreground is the user's own Take over. The helper launches a `.cmd`/`.bat` wrapper through `cmd.exe` and follows the launched process's live descendants, so a `.cmd` or other launcher's child GUI window is the target; console host windows (`cmd`/conhost/Windows Terminal) are reported only as a diagnostic and never returned as the target. On every platform this build ships the **web driver**: pages are background tabs of the bundled browser over WebDriver BiDi, created with `background: true` so nothing the model loads moves the user's tab. When the launcher started the browser with a debugging port (the marker the mount leaves under the harness home asks for one at the next start), the tabs join the user's own window and the user can click them; otherwise the driver runs its own headless browser and the panel is the way in.

### When to choose it

Choose it wherever a model should use a program rather than a shell — a GUI tool, an installer, a game, a web app — and the user's own screen must stay theirs: no window coming forward, no tab switching, no focus leaving what the user is doing. Programs and web pages share one surface, so the model does not learn two APIs.

### Minimal configuration

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` offers the tools to no model. |
| `models` | `[]` | Models that get the tools; empty means every model. |
| `maxElements` | `400` | The most elements one observation lists (10 to 2000). |

Every field is volatile: an edit lands on the next request without remounting.

### The tools

| Tool | Arguments | Result |
|---|---|---|
| `app_start` | `command` with `args` and `cwd`, or `url` for a background browser tab; `name` optional | The first observation |
| `app_look` | `app`; `element` to list only what is inside it; `screenshot` for models that view images | The UI as a numbered list |
| `app_click` | `app`; `element`, or `x` and `y`, or `scroll` (`up`, `down`, `left`, `right`) | The new observation |
| `app_type` | `app`, `text`; `element` to replace an editable element's content | The new observation, taken once the tree carries the typed text (bounded wait, ~800 ms) |
| `app_key` | `app`, `key` — `Return`, `ctrl+s` | The new observation |
| `app_go` | `app`, `url` (web pages only) | The new observation |
| `app_stop` | `app` | `Closed <name>.` |

A target is named by the model, or after its program (the file name, without `.exe`), or after the host of its web address. A second target of the same name gets ` 2`, ` 3`, … appended, and names match without regard to case.

### What a refusal says

A tool call that cannot do what was asked does not fail: its result is the reason, written for the model. An unknown name lists the names that are running. An element number outside the last observation says to look again. An element that changed under its number is refused with the app's current state included, so the model need not call `app_look` first. An app that closed while it was driven is reported as closed. A program or page with no accessible elements adds a note: a model without image input is told the target cannot be inspected and should report that rather than retrying, while a model that views images is pointed at `app_look { screenshot: true }`. `app_go` on a program names `app_start { url }`; a start with no GUI window or only a console window names the launcher/wrapper alternative and `app_start { url }` for a web page. A driver's own failure arrives as `Could not <action> <name>: <reason>`.

### The panel remote

The `appRunner` service (`AppRunnerService`) is what the Apps panel calls. It is the user's side of the feature: no tool of the model's calls it.

| Method | Request | Result |
|---|---|---|
| `status` | `AppsStatusRequest`: `sessionId` | `AppsStatus` — the session's targets (`AppsTarget`: name, title, kind, size, pid when there is one, `canShow`), its action log (`AppsLogEntry`: time, target, action, failed), and `unavailable`, the reason programs or pages cannot run here when they cannot |
| `frame` | `AppsTargetRequest`: `sessionId`, `app` | `AppsFrame` — the target's window as `png` bytes, with its `width` and `height` |
| `show` | `AppsTargetRequest` | Brings the target to the user |
| `hide` | `AppsTargetRequest` | Sends the target back to the background |
| `stop` | `AppsTargetRequest` | Closes the target and the program behind it |
| `input` | `AppsInputRequest`: the target and one `event` | Forwards a pointer, wheel, or key event from the panel's live view |

A refusal reaches the panel as a `RemoteError` with the code `appRunner/<reason>` — `unknown-app`, `range`, `stale`, `gone`, `unavailable`, `unsupported`, `failed` — and the same message the model would read.

### Events

| Event | Payload | When |
|---|---|---|
| `apps/changed` | `sessionId` | A session's targets or its action log changed |

Targets are closed by `app_stop`, by the panel's Stop, when their session is disposed, and when the plugin shuts down — which also closes whatever ran them.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| Source | Owns |
|---|---|
| `src/driver.ts` | The seam: `Driver` (start, observe, click, type, key, go, frame, input, show, hide, alive, stop, dispose) and `DriverTable`, the factories a build provides by kind of target. |
| `src/drivers.ts` | Which drivers this build can create. |
| `src/png.ts` | PNG encoding over the Node's own zlib, the blue-first to red-first channel swap the Windows capture needs, and the header read that sizes a finished picture. |
| `src/values.ts` | The members a driver's payload is read with; every refusal names the part that was wrong. |
| `src/linux/` | The Linux driver: the private desktop, its buses, the sway IPC, the virtual seat, and the accessibility reader. |
| `src/win/` | The Windows driver: the C# helper source, its compile into the DSH cache, the JSON-lines protocol, and the driver over it. |
| `src/web/` | The web driver: the BiDi client over the Node's own WebSocket, the in-page outline collector, and the background-tab driver. |
| `src/runner.ts` | Targets per session, one operation at a time, the action log, the check behind an element number, and shutdown. |
| `src/observe.ts` | The observation text and the element identity behind the stale check. |
| `src/tools.ts` | The seven tool definitions and how a result carries text and an image. |
| `src/index.ts` | The host plugin: the runner, the live settings gate, the panel remote, and the session cleanup. |
| `src/tools-plugin.ts` | The preset-scoped tool half: which models get the tools, the capability-aware guidance section, the per-model `screenshot` parameter, screenshot storage, and the request tool shaper. |
| `src/service.ts` | The `appRunner` remote, the live settings accessors, the shared runner, and how a refusal reaches the panel. |
| `src/error.ts` | `AppError`, the one failure type: a code, and a message written for the model. |
| `src/types.ts` | What a driver reports, a tool returns, and the panel asks for; the `appRunner/*` error codes. |

The runner keeps one order and one owner. A session gets its own app driver with its first program and loses it with its last target; the page driver is one for the whole host, created by the first page. Starts and stops of a session keep their order, and nothing the model or the panel asks of one target interleaves: the runner hands a driver one operation at a time. An element number is resolved against a fresh observation and refused when the element at that number no longer has the same reference, role, and name. A program whose first look fails is closed again at once, so nothing runs unowned. A start that was queued behind its session's release is refused rather than run on a closed session.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### The seven app tools

#### What the model sees

Seven tools on every request of a model they are offered to — `app_start`, `app_look`, `app_click`, `app_type`, `app_key`, `app_go`, `app_stop` — each with its description and parameters, plus one tool-scoped system-prompt section (`tool:app_runner`) that is empty when the tools are not offered and otherwise has two capability-aware variants. Both variants say to use the app tools for interactive GUI programs and web pages, start a program with `app_start { command, args, cwd }` and a page with `app_start { url }` (a background browser tab) rather than launching a browser executable as `command`, that nothing raises a window or takes focus, and that every action returns fresh state. The visual variant mentions `app_look`'s `screenshot: true` and says to use a screenshot or report when no elements are exposed. The text-only variant says the model cannot view screenshots and must report a target whose `app_look` has no accessible elements instead of retrying. `app_look` carries the `screenshot` parameter only for a model whose catalog entry lists image input; for every other model the parameter is absent from what the model receives. Every shipped preset mounts its own tools half while all request shapers are host-wide, so the per-model image-input lookup lives on the shared `appRunner` service: an inactive preset's shaper reads the capability the active preset resolved and never strips `screenshot` from a model that views images.

#### Token effect

Fixed for an offered model: the seven schemas plus the chosen guidance paragraph (roughly 200 tokens by the harness's characters-per-four estimate) on every request. Zero for a model outside `models` and for every model while `enabled` is `false`, because neither the tools nor the guidance section are sent. `app_look`'s `screenshot` property costs its small schema share only for models that view images.

#### KV Cache effect

Prefix-stable. The declarations and guidance are identical from one request to the next, so whatever a provider folds into its cached prefix from them does not change. The block changes only when the model changes — another model in `models`, or a switch to one that cannot view images and so receives the text-only guidance and `app_look` without `screenshot` — and that request is not a prefix match with the earlier ones.

### An observation

#### What the model sees

Text, always. A header line such as `app "notepad" — window "Untitled - Notepad"` — a web page is headed by its address, and a narrowed look adds ` — inside [4] …` — then one line per element: its number, indentation by nesting, the role, the accessible name, the value when it differs from the name, the states that matter (`checked`, `disabled`, `editable`, `expanded`, `focused`, `modal`, `pressed`, `read-only`, `selected`), and its box in window pixels where the program reports positions: `[4] entry "Search" = "cats" (editable focused) @ 1,2 30x20`. A refusal that carries the current state uses the same text. An empty element list adds `No accessible elements were reported. …`: the text-only variant says the model cannot view screenshots and should report the limitation; the visual variant points at `app_look { screenshot: true }` (or names the screenshot as the only view when one was requested).

#### Token effect

Capped and data-dependent. A name or a value is cut at 160 characters, the list stops at `maxElements` elements or at 24,000 characters with a line saying so, and `app_look { element }` narrows it to one element. A small dialog is about 120 tokens; no observation exceeds roughly 6,000.

#### KV Cache effect

Append-only. An observation is a tool result — a new message at the end of the conversation — and replaces nothing before it. A later observation of the same app is another new message; the earlier ones stay as they were, and compaction treats them like any other tool result.

### A screenshot

#### What the model sees

With `app_look { screenshot: true }`, the observation's text and an image of the window, delivered as the tool result's image block with a line naming its size — `Screenshot: 1280x800 pixels`, plus `scaled down from the … window; positions above count in window pixels` when the attachment store reduced it. A model that cannot view images does not receive the parameter; one that asks for a screenshot it cannot get is told `No screenshot is included: this model cannot view images.`

#### Token effect

Conditional: the image's cost by the provider's own image accounting, only when the model asked and only for a model that views images. The text beside it gains one line.

#### KV Cache effect

Append-only, like the text in the same result: the image is part of a new message and changes no earlier one.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

A driver keeps to the seam — it is never called twice at once on one target, it closes everything it started in `dispose`, and it brings a target to the user's screen in `show` and nowhere else. On the web driver, `show` is the panel's Show tab (`browsingContext.activate`); there is no way to send a tab back, so none is offered.
- **Consumer-visible gap** — a Linux program's elements come from its accessibility tree: a program that publishes none (some games) yields an empty observation, usable only by a model that works from the screenshot's pixels by coordinates. Xwayland windows report their element boxes in workspace pixels and are shifted back onto the window; the shift is inferred from the first element's origin.
- On Windows, keys and coordinate clicks are **posted to the program's window**, never through the system input queue — the result of a `app_key` on that route says so. Posted input reaches the child that owns the window's keyboard focus; typed text goes in as characters (`WM_CHAR`) and key names resolve through the program's own layout (`VkKeyScanW`). Programs that read the system's live key state do not see posted input: accelerator tables (`ctrl+o`) and modal-dialog loops (`Escape`) ignore posted chords and keys, so work them through element clicks; not every program acts on posted mouse messages; UI Automation actions, which most programs expose, are the usual route and are tried first. A classic Win32 menu bar cannot hold its dropdown open while the user's foreground is restored after an element action — ribbon and toolbar controls (`InvokePattern`) need no activation and work cleanly in the background; the focus guard returns the user's foreground at once when a pinned program's menu, dialog, or window takes it anyway. A program that laid itself out while hidden gets a 960×640 window on its first show, still at the bottom of the stack. A program that forces itself fullscreen or asks for elevation shows its own behavior: the window is real — and a program can raise its own dialogs (a file chooser, a system "Open with" pane) onto the desktop; the promise covers this driver's operations, not windows the program raises.
- UWP/Store apps cannot be tracked: their launcher stub exits and the real window belongs to `ApplicationFrameHost`, so `app_start { command: "calc.exe" }` on Windows 10 reports the stub's exit rather than Calculator. Classic Win32 programs (notepad, mspaint, installed games) are the Windows targets this driver is for.
- The Windows helper is compiled the first time it is needed, into `DSH_HOME/app-runner/helper/`, and the compiled cache is keyed by the source text: an unchanged source never compiles twice. The first compile can take a few seconds, and Windows Defender may look at the fresh `Helper.exe` once — the source sits readable beside it, so the machine runs code it can read before it runs it. `WindowsAppDriver.selftest()` runs every helper primitive against Notepad once and reports one verdict per primitive; it is the maintainer's own check on a Windows machine.
- Launcher and wrapper programs: the Windows helper follows the launched process's live descendant tree and ignores console host windows, and the Linux driver matches the first window on the target's isolated workspace, so a `.cmd`/`.sh` launcher that starts the real GUI as a child is driven through that child. If no GUI window appears, or only a console window appears, the start is refused with the launcher/wrapper alternative and `app_start { url }` named. A launcher that hands off to an unrelated process tree or to another Linux workspace can still yield “no window”; UWP/Store apps remain untracked as above.
- On the web driver, clicks and typing go through the page's own script route, keys through the protocol's input route — none of it touches the browser's own controls, and a key the browser would eat (new tab, address bar) cannot be sent at all. The outline tags elements with a `data-dsh` attribute, which stays in the page's DOM. The panel's pointer input is synthesized events inside the page, so anything outside the page's DOM (scrollbars, browser UI) does not take it. When the launcher's browser was started before the marker existed, the first session's pages run in the driver's own headless browser until the launcher restarts.
- The Linux driver needs the machine's D-Bus daemons, `at-spi2-registryd`, and (for X11 programs) Xwayland. A stock KDE Plasma Wayland box supplies all three from its own dependency closure — `dbus`, `at-spi2-core` through `kwin`, and `xorg-xwayland` through `plasma-workspace` — so nothing has to be installed for the driver; the pieces a desktop does not ship (the compositor, `grim`, and the keyboard data) are the archive's own. The bundled compositor runtime ships the compositor, its libraries, and the screenshot and keyboard data; every one of its libraries, soname aliases included, carries its own `DT_RUNPATH`, so the loader never leaves the runtime for a dependency it ships. When the bundled compositor cannot run — it exits before its socket, whatever the timing, not a fixed probe window — an installed compositor is tried before the failure is reported, and the child's stderr is the reason shown. The installed one runs as a plain copy of the machine's binary, because some distributions ship the compositor with file capabilities and some kernels and containers refuse to execute those in place. With `compositor: installed` the driver is not offered at all.
- The Linux desktop's run dir sits on a short temp path, because dbus-daemon refuses a socket path over 99 bytes: the install path never decides whether a desktop can start, and a too-deep `TMPDIR` is refused up front with the limit named. The model's programs get their own `HOME` and `XDG_*` directories under the desktop and no inherited `XAUTHORITY`, so they neither read the user's files nor reach the user's X11 session. A start that fails takes its children and both directories down; a harness killed outright is swept on the next driver start (each desktop records its run dir and child pids). The virtual pointer is bound at version 2 (its axis requests exist only there), and wheel input is sent in the protocol's 120-units-per-notch steps, positive down, as one frame per axis — source, discrete event, smooth event, frame — with no `axis_stop` in that frame: wlroots keeps one pending axis event per axis and delivers it on the frame, so an `axis_stop` arriving before the frame would replace the scroll with a zero one. The coordinates the panel sends move the pointer to where the wheel was rolled, and a smooth wheel's sub-notch deltas carry between events, so a touchpad's many small deltas add up. The panel's live-view wheel, the model's `app_click` scroll actions, and the driver's own live suite roll the same scrollable GTK target.
- **Consumer-visible gap** — the panel is a separate client package; this package emits `apps/changed` on the host and serves the remote, and forwards nothing to a client by itself.
- The stale check compares an element's reference, role, and name. Content that changed under the same name — a counter still titled "Count", a list reordered with identical entries — is acted on; a driver that wants more gives each element a reference that follows the element itself.
- A program that reports no accessible elements yields an empty observation with the note described above; a model without image input cannot inspect it and is told to report that, while a viewing model can use a screenshot.
- Two programs with the same file name are told apart only by the number appended to the second.
- What a raw key reaches is the driver's to keep true (a key posted to one window is not a key typed into the system); the core reports the outcome and documents nothing about the route.
- A host that is killed cannot close its apps. Making its programs exit with it is a driver's duty, not the runner's.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Fork addition (FORK.md §1). The tools stand on upstream's `defineTool` with a `when` activation condition (`packages/core/tools`) and on the standing per-request shaper list (`registerRequestToolShaper`, the `fork(slr-unload)` seam in agent-loop), which is what removes `screenshot` per model. The activation condition also warms the per-model image lookup, so the shaper — which is synchronous — never has to guess.

The tests drive a scriptable fake driver (`tests/fake-driver.ts`): the runner, the observation text, the tools over a real Agent, and the plugin mount over the real tool registry and agent loop. The Linux driver runs against the machine's own compositor, buses, and a GTK fixture (`tests/linux/driver.spec.ts`, skipped where the machine lacks the pieces) with the wire layers unit-tested against scripted peers; naming an extracted archive's runtime in `DSLRH_TEST_RUNTIME` (the path to its `compositor-runtime/`) runs the same suite against the shipped runtime itself, so a stock box with no installed compositor verifies the bundle. the Windows driver runs against a fake helper over the real compile-and-spawn pipeline (`tests/win/`, where the test's `csc.exe` builds a shim that runs the fake), so every protocol branch is exercised here and the helper itself runs for the first time on a Windows box. `src/driver.ts` is types-only and excluded from coverage like `src/types.ts`.

</details>
