---
description: "Options for the model-unload plugin inside the SLR Runtime provider card on the Models settings page: the master switch, the GPU command list, the per-model unload flag, and the watcher thresholds."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-fork-slr-unload

## Summary

The Models-page face of the model-unload plugin. It registers one keyed entry on the Models settings page's provider-card slot under the pi-ai namespace, so the SLR Runtime provider card gains an options area: the master switch, the GPU-command list with restore-to-inherited, the per-model "offer the unload flag" toggles (fed from the session catalog's `slr-runtime` group), and the reserve/horizon numbers under Advanced. Every read and write rides the shared configForms service against the host plugin's `slr-unload` namespace; the card renders nothing for any other provider or for an unconfigured row. Copy ships in all eight languages.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Ship it beside `@deepseek-ai/dsh-slr-unload` (its options would be unreachable without this card) and `@deepseek-ai/dsh-client-ui-settings-models` (it owns the provider-card slot and the settings mirror this card reads through).

### When to choose it

Choose it whenever the model-unload plugin ships in a web composition. Skip it in headless or SDK compositions; the namespace stays editable through the profile patch there.

### Minimal configuration

None. The card reads and writes the `slr-unload` namespace's volatile fields; defaults come from the host schema.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| Source | Owns |
|---|---|
| `src/client/index.ts` | The keyed `settings.models.provider-card` registration (key `llm-pi-ai`), the dictionary registration, the configForms binding, and the model list from `ctx.remote.session.modelCatalog()`'s `slr-runtime` group. |
| `src/client/SlrUnloadCard.tsx` | The area: master switch, GPU list textarea + restore-to-inherited (the form's `base` layer, narrowed through a guard), per-model switches, the Advanced reserve/horizon inputs, and the failure alert. |
| `src/client/locales.ts` | The eight dictionaries (`forkSlrUnload` namespace). |
| `tests/slr-unload-card.client.spec.tsx` | Registration, the SLR-only rendering rule, and every write flow. |

The card renders only for `provider.provider === 'slr-runtime'` while the row is configured; the Models page itself is untouched (the slot contract in `ui-settings-models` is the single coupling point).

</details>

-----

<a id="model-experience"></a>
## Model Experience

### The unload options area

#### What the model sees

Nothing from this package — it is a browser-side options card registering no tool, prompt section, or message. What it controls is the host plugin's behavior (see `@deepseek-ai/dsh-slr-unload` for the marker lines and trigger rules).

#### Token effect

None of its own. The settings it writes shape when the host unloads the model, which decides whether a command's result carries one marker line.

#### KV Cache effect

None of its own; the host plugin's account covers the served model's cache.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The model list arrives from the session catalog, so a model added to the provider's profile appears here after the next catalog load, not instantly.
- `minGrowthMb`, `osBaselineMb`, `busyWaitMs`, and `skipPatterns` stay patch-file fields (rarely-touched knobs; the Advanced area stays two fields by design).

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Fork addition (FORK.md §1). The keyed slot registration follows the ui-settings-mcp pattern (business face through `inject`, locale through the entry's `locale` option); the restore action targets the form's inherited `base` layer, which is the host schema default while the user layer carries no `gpuPatterns`.

</details>
