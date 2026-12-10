---
description: "Frees the SLR Runtime model's memory around memory-heavy shell commands: unload on demand or while free memory runs out; the model reloads on the next request."
kind: "package-reference"
---

# @deepseek-ai/dsh-slr-unload

## Summary

Frees the local model's memory for the commands that need it. When a session runs on an SLR Runtime endpoint (proved, not assumed: loopback address, the `slrcpp` fingerprint on `GET /v1/models`, the session's own model listed), the plugin unloads the model around a foreground `bash`/`pwsh` command — up front for GPU-using or `unload_model`-flagged commands, and while any of them runs when free memory is about to run out. The runtime reloads on the next request; one marker line tells the model what happened, and a failed unload never fails the command.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount it beside the shell tools (`dsh-tool-bash`/`dsh-tool-pwsh` mount in the agent presets; this plugin mounts at the host plane, ahead of them).

### When to choose it

Choose it when the model server runs on the same machine as the harness and the model is large relative to the memory its commands need. Without it, a build or a test suite competes with the loaded model and can push the machine into the OOM killer. Skip it when the model runs on another machine, or in enough memory that nothing contends.

### Minimal configuration

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` provides no service, offers no flag, and watches nothing. |
| `gpuPatterns` | (see `src/config.ts`) | Command substrings that mark a command as GPU-using; a match unloads before the start. |
| `skipPatterns` | watch/serve/server/daemon/dev/start | Long-lived commands the GPU rule skips (no clear end). |
| `reserveMb` | `1536` | Free memory at or below which the watcher fires immediately. |
| `horizonMs` | `3000` | How far ahead the pace rule projects free memory. |
| `minGrowthMb` | `256` | Take-up a command must show before the pace rule may fire. |
| `minGainMb` | `512` | The model's measured footprint below which an unload frees nothing worth the reload. |
| `busyWaitMs` | `10000` | How long an unload waits for a busy model before continuing anyway. |
| `flagModels` | `[]` | Model ids whose sessions see the `unload_model` tool flag. |

Every field is volatile: an edit (the Models page's SLR Runtime card is the UI) lands on the next command without remounting. The generated [configuration catalog](../../../docs/config-catalog.md) is the exhaustive source.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Three surfaces share one plugin:

| Source | Owns |
|---|---|
| `src/config.ts` | The volatile schema and the rule tables' defaults. |
| `src/classify.ts` | GPU and long-lived command classification (case-insensitive substring). |
| `src/memory.ts` | Free-memory reading (`MemAvailable` on Linux, `os.freemem` elsewhere). |
| `src/endpoint.ts` | The session → SLR endpoint evidence chain (selection → provider directory → settings document → loopback → fingerprint). |
| `src/slr.ts` | The `/v1/models` fingerprint probe (cached per endpoint+model, 60 s) and the `POST /unload` client with its busy poll. |
| `src/marker.ts` | The marker lines and the insertion before a result's trailing status markers. |
| `src/hook.ts` | The `tools/execute` around-dispatch listener (up-front unload + watcher) and the `tools/post-execute` listener (marker insertion). |
| `src/index.ts` | The `modelUnload` service marker the shell tools probe, the per-request tool shaper, and the wiring. |

The watcher samples free memory every 50 ms. It fires at the reserve, or — when the command's take-up pace projects free memory below the reserve within `horizonMs` — early, because the unload takes about a second (measured: 0.15–0.95 s GPU/RAM) and a parallel consumer can take several GB in that time. Every rule is gated on the model's **measured** footprint (`GET /memory`, SLR Translator ≥ 3.094): the unload fires only when `vramMiB + ramMiB` clears `minGainMb`, so an unload that frees nothing is never taken. On an older runtime the route answers 404/501; the class-based up-front rules then keep their tested judgment and the watcher stays quiet — it never fires blind.

The per-request shaper rides the agent-loop's standing shaper list (`registerRequestToolShaper`, fork(slr-unload) seam in `agent-loop`): the flag survives onto a request only when its model is in `flagModels`. The shell tools advertise the parameter only while the `modelUnload` service exists.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### The unload_model flag

#### What the model sees

A boolean `unload_model` parameter on `bash`/`pwsh` — offered only to sessions whose model is configured for it. Setting it asks for the unload before the command starts; combining it with `run_in_background` is rejected with an explanatory error. The result gains one marker line, before the trailing status markers so `[exit code: N]` stays last and the terminal card's exit pill keeps working: `[model unloaded before this command (you asked for it); it reloads on your next request]`. The parenthetical names the reason — a GPU match reads "this command uses the GPU, which has no headroom to spare", the reserve fire "free memory reached the reserve", the pace fire "free memory was about to run out", and a failed attempt turns into `[model unload failed (<reason>); the command ran with the model still loaded]`.

#### Token effect

One marker line per unload — typically zero lines per session; a failed unload adds one failure line.

#### KV Cache effect

The result text changes by one inserted line; request prefixes stay stable. The runtime-side unload itself discards the served model's KV cache — the next request pays a full re-prefill, which is why every automatic rule is gated on memory actually running out.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A command that takes more memory than is free plus what the unload frees in about a second can still fail; only foreknowledge (the flag) covers that case.
- VRAM cannot be observed across GPU vendors and Windows driver spillover, so the GPU rule is a classification, not a measurement.
- `osBaselineMb` assumes the model holds "total − baseline − free"; other memory-hungry apps make an unload gain less than expected.
- Timeout-promoted and `run_in_background` commands stop being watched (no clear end); persistent shells never see the flag.
- Another client of the same runtime (SLR Translator itself) can reload the model mid-command; `/unload` still refuses to truncate a request in flight.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Fork addition (FORK.md §1). The `tools/execute` seam is shared with the timeout policy; the listeners stay independent. The unload latency and allocation-speed numbers behind the defaults were measured on the dev pod against SLR Translator v3.093 (unload 0.15–0.2 s GPU / 0.86–0.94 s RAM at 128k context; single-thread take-up ≈1 GB/s, 8 threads ≈3 GB/s); the Windows figures arrive with the first real run on that machine.

</details>
