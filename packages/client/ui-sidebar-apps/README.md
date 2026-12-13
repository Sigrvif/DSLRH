---
description: "Right-Sidebar Apps tab: the user's window on the programs and pages the model runs — live view, action log, Take over, Show tab, Stop (fork addition)"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-sidebar-apps

English | [中文](README.zh.md)

## Summary

One right-Sidebar tab per session that shows what the model runs: a chip per target, the selected target's live view, the action log, and the user's own buttons — Take over, Hand back, Show tab, Stop. The tab opens by itself the first time the model starts something in the session on screen and stays closed once the user closes it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount beside the other client plugins. It needs the `slots`, `locale`, `sidebarRight`, `sidebarRightTabs`, and `remote` services, and mounts the `appRunner` remote from `@deepseek-ai/dsh-app-runner/remote` itself. The host side is `@deepseek-ai/dsh-app-runner`; without a driver on this system the panel shows the host's own unavailable reason.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| Source | Owns |
|---|---|
| `src/client/index.ts` | The tab type, the slots, the remote mount, and the auto-open rule. |
| `src/client/model.ts` | The panel state: status and frame polling, the selection, the user's actions. |
| `src/client/AppsBody.tsx` | The strip, the live view with its forwarded pointer and keys, the log, the buttons. |
| `src/client/AppsTitle.tsx` | The tab title. |
| `src/client/locales.ts` | Copy in the eight shipped languages. |

The frame pace is 4 frames a second while quiet and about 12 while the user interacts, and the loops run only while the body is mounted — a closed tab polls nothing. Pointer and wheel events are scaled from the rendered view to the target's pixels before forwarding.

</details>

-----


One right-Sidebar tab per session that shows what the model runs: a chip per target, the selected target's live view (a few frames a second, faster while the user interacts, only while the tab is open), the action log, and the user's own buttons — **Take over** and **Hand back** for a window, **Show tab** for a page, **Stop** for everything. The tab opens by itself the first time the model starts something in the session on screen and stays closed once the user closes it. Nothing here is the model's to touch: no tool reaches these buttons.

<a id="model-experience"></a>
## Model Experience

### The user's watch surface

#### What the model sees

Nothing arrives from this package itself: it registers no tool, no prompt section, and no request listener. Its buttons and forwarded input issue `appRunner` remote calls against the host package (`@deepseek-ai/dsh-app-runner`), which owns everything model-visible — the seven `app_*` tools and their observations. Opening the tab, taking a window over, showing a tab, and stopping a target are the user's operations and appear in no model surface; the model learns of a Stop only as the target's disappearance from its own next look.

#### Token effect

Zero on its own — polling, rendering, and the action log are browser-local. No system-prompt section, no tool schema, and no standing instruction ride any request because of this package.

#### KV Cache effect

None; this package neither assembles nor sends a provider request. The host package's tools own whatever prefix-cache consequence the model's app work has.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The live view is a PNG per poll, not a stream: fast play needs the host's desktop modes, not this panel.
- Keys typed into the live view go to the focused view as forwarded key events; there is no clipboard sync, drag, or hover.
- The tab opens for the session on screen only; a background session's changes wait until the user looks at it.

<a id="dev-note"></a>
### Dev Note

Fork addition (FORK.md §1). The `apps/changed` forwarding entry in `packages/api/remotes/src/remote-events.ts` is the one upstream-file hunk this panel needs (with the app-runner types pulled into that face's compilation and the liveshare endpoint classification, both recorded in FORK.md §2).
