# Computer use

English | [中文](computer-use.zh.md)

Computer use lets a model observe and operate the local desktop through a configured provider. The shared DSH capability is called **computer use**; **Cua Driver** names the upstream implementation.

[Computer Use](../../packages/experimental/cua-bundle/README.md) provides an optional experimental switch for macOS CUA permission setup.

The [`macOS CUA provider`](../../packages/experimental/cua-macos/README.md) uses the [shared CUA objects and executor](../../packages/experimental/cua/README.md), which enforce application consent through User Questions and profile configuration.

The CUA provider owns `ctx.cuaAccess` for system-permission status, explicit system requests, and application revocation. Its [permission page](../../packages/experimental/cua/README.md) projects these controls; app/window operations enforce the provider's consent policy before dispatch.

| Permission type | Meaning |
|---|---|
| `CuaApplicationId`, `CuaApplicationGrant` | A platform-provided application identity and its displayed saved decision. |
| `CuaSystemPermission` | Accessibility or Screen Recording, selected by the human. |
| `CuaPermissionProcess`, `CuaSystemPermissionState` | Native privilege checks, observed helper/parent processes, and the application identified by macOS process responsibility at helper startup. Application metadata is absent if the optional system query or application lookup is unavailable. |
| `CuaApplicationState` | Saved grants, refused applications, and whether persistence is available. Session-only grants remain internal to the provider. System observations and application icons are queried separately so the page can display each result as it arrives. |

## Choose a provider

Mount [`dsh-computer-use`](../../packages/computer-use/computer-use/README.md) and one provider in the same composition. Both Cua Driver providers are experimental public npm packages and require explicit activation.

| Provider | Runtime |
|---|---|
| [Cua Driver MCP](../../packages/experimental/computer-use-cua-driver-mcp/README.md) | An already installed `cua-driver` executable connected through MCP |
| [Cua Driver native](../../packages/experimental/computer-use-cua-driver-native/README.md) | The platform-native runtime installed with the npm dependency |

Each provider supplies its upstream tool catalog. The shared service registers only a name and rejects any second provider, including another instance with the same name. It has no common desktop-operation methods or model-controlled selector.

## Lifetime and desktop sharing

A provider retains its registration while it shuts down its tools and owned resources. Startup failure releases the attempted registration. The MCP provider keeps its registration during reconnects.

One registered provider does not reserve a desktop for a Session. Callers coordinate complete observe, act, and verify workflows across Sessions and separate DSH processes. A cancelled call cannot undo input that the desktop already received.

## Results and platform requirements

Tools use the normal execution pipeline and Session log. Image-capable model routes with an attachment store receive durable screenshots; unsupported image routes receive the existing MCP image diagnostic. Provider READMEs own installation, permission, and platform limitations.

The [decision record](../../.agents/notes/implemented/architecture/2026-09-12-computer-use-provider-registration.md) explains the registration-only service and the two Cua Driver integrations.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxapprunner--apprunnerservice"></a>

### `ctx.appRunner` — `AppRunnerService`

The panel's window on the app tools: one session's targets and action log, a target's window as an image, and the user's own requests for a target — bring it forward, send it back, close it, and type or click in it. Bringing a target forward starts here, at the user's request; no tool of the model's reaches it.

```ts cordis-catalog
/**
 * Whether the app tools are offered to models, read live from the settings.
 * @returns the master switch's current value.
 */
enabled(): boolean

/**
 * The models that receive the app tools, read live from the settings.
 * @returns the configured model allowlist; empty means every model.
 */
models(): readonly string[]

/**
 * Whether a model's image-input capability is already known to any preset tool half.
 * @param provider - provider route id.
 * @param model - model id within the route.
 * @returns true or false once resolved, otherwise undefined.
 */
cachedImageViewing(provider: string, model: string): boolean | undefined

/**
 * Remember a model's image-input capability for every preset tool half.
 * @param provider - provider route id.
 * @param model - model id within the route.
 * @param viewable - whether the model accepts image input.
 */
rememberImageViewing(provider: string, model: string, viewable: boolean): void

/**
 * The session's targets and action log.
 * @param request - the session to report on.
 * @returns the targets, the log, and what cannot run on this system when something cannot.
 */
@Remote status(request: AppsStatusRequest): Promise<AppsStatus>

/**
 * A target's window as PNG bytes, for the panel's live view.
 * @param request - the session and the target to capture.
 * @returns the encoded image and its size in pixels.
 */
@Remote async frame(request: AppsTargetRequest): Promise<AppsFrame>

/**
 * Brings a target to the user, from the panel's button.
 * @param request - the session and the target to bring forward.
 * @returns when the target is in front of the user.
 */
@Remote('show') async show(request: AppsTargetRequest): Promise<void>

/**
 * Gives a target back to the background, from the panel's button.
 * @param request - the session and the target to send back.
 * @returns when the target is off the user's screen again.
 */
@Remote('hide') async hide(request: AppsTargetRequest): Promise<void>

/**
 * Closes a target and the program behind it, from the panel's Stop button.
 * @param request - the session and the target to close.
 * @returns when the target is closed.
 */
@Remote('stop') async stop(request: AppsTargetRequest): Promise<void>

/**
 * Forwards one input device event from the panel's live view.
 * @param request - the session, the target, and the event to forward.
 * @returns when the event reached the target.
 */
@Remote('input') async input(request: AppsInputRequest): Promise<void>
```

Source: [`packages/computer-use/app-runner/src/service.ts`](../../packages/computer-use/app-runner/src/service.ts)

<a id="ctxcomputeruse--computeruseregistry"></a>

### `ctx.computerUse` — `ComputerUseRegistry`

Owns one optional provider registration in the shared computer-use service.

```ts cordis-catalog
/**
 * Reserve the sole provider slot until the contribution is disposed.
 * A second registration fails even when it repeats the current name. Providers
 * must stop their tools and await owned work before releasing this registration.
 * @param name - provider-owned name used in registration diagnostics.
 * @returns the effect disposer for this exact registration.
 */
register(name: ComputerUseProviderName): () => Promise<void>
```

Source: [`packages/computer-use/computer-use/src/index.ts`](../../packages/computer-use/computer-use/src/index.ts)

<a id="ctxcuaaccess--cuaaccess"></a>

### `ctx.cuaAccess` — `CuaAccess`

Browser controls for provider-owned native permission and application decisions.

```ts cordis-catalog
/** Read PTC execution state separately from native permission checks.
 * @returns Whether the shared runtime retains memory and has an editable profile entry.
 */
@Remote ptcConfiguration(): { persistent: boolean; writable: boolean }

/** Persist in-memory PTC execution through the existing profile editor and Loader lifecycle.
 * @returns Completion after the shared runtime reload; already-persistent runtimes are left intact.
 */
@Remote async enablePersistentPtc(): Promise<void>

/**
 * Read fresh stored application decisions without issuing a native request.
 * @returns Saved grants, refused applications and durable-storage availability.
 */
@Remote applications(): Promise<CuaApplicationState>

/**
 * Inspect system privileges independently of application decisions and icons.
 * @returns Fresh native preflight and launch metadata.
 */
@Remote async systemStatus(): Promise<CuaSystemPermissionState>

/**
 * Load presentation icons separately from application decisions.
 * @returns Optional native PNG icons keyed by executable path; applications without paths are skipped.
 */
@Remote async applicationIcons(): Promise<Record<string, string>>

/**
 * Request a system privilege explicitly selected by the user.
 * @param permission macOS privilege to request.
 * @returns Preflight state after requesting; a false value never implies consent.
 */
@Remote async requestPermission(permission: CuaSystemPermission): Promise<CuaSystemPermissionState>

/**
 * Open the macOS privacy pane selected by the user.
 * @param permission Corresponding system privilege.
 * @returns Completion after macOS accepted the open request.
 */
@Remote async openSettings(permission: CuaSystemPermission): Promise<void>

/**
 * Remove saved and session access and join affected operations.
 * @param id Application identity displayed on the permission page.
 * @returns Completion after persistence and cancellation; dispatched input cannot be undone.
 */
@Remote revoke(id: CuaApplicationId): Promise<void>

/**
 * Clear this application's refusals across sessions so each session may ask for access again.
 * @param id Refused or revoked application displayed on the permission page.
 * @returns Completion after clearing refusals; no permission is granted and no action is replayed.
 */
@Remote async retryApproval(id: CuaApplicationId): Promise<void>
```

Source: [`packages/experimental/cua/src/access.ts`](../../packages/experimental/cua/src/access.ts)

<a id="apps-events"></a>

### `apps/*` events

<a id="appschanged--emit"></a>

#### `apps/changed` — emit

A session's targets or its action log changed: one started or closed, or an action was logged.

```ts cordis-catalog
/**
 * A session's targets or its action log changed: one started or closed,
 * or an action was logged.
 * @mode emit
 * @param sessionId - the session whose targets or log changed.
 */
'apps/changed'(sessionId: SessionId): void
```

Types: [SessionId](core.md)

Source: [`packages/computer-use/app-runner/src/types.ts`](../../packages/computer-use/app-runner/src/types.ts)
<!-- END GENERATED cordis-surface -->
