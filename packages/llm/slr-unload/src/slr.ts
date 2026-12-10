/**
 * The SLR Runtime client: the `/v1/models` fingerprint that answers "is this
 * endpoint an SLR Runtime", and the `POST /unload` call that frees a loaded
 * model. The runtime answers `/unload` only once the model's process is gone,
 * so a settled call means the memory is genuinely free; a model with a
 * request in flight is reported `busy` instead of stopped, so a generation
 * the harness knows nothing about is never truncated.
 *
 * fork(slr-unload): both routes exist since SLR Translator v3.093; see the
 * package README for the wire contract this module codes against.
 * @module
 */

/** One entry of the runtime's model listing, narrowed to what this reads. */
interface ModelEntryWire {
  readonly id?: unknown
  readonly owned_by?: unknown
  readonly status?: { readonly value?: unknown } | undefined
}

/** The wire shape of the runtime's model listing. */
interface ModelsListWire {
  readonly data?: unknown
}

/** The wire shape of an unload answer. */
interface UnloadAnswerWire {
  readonly unloaded?: readonly unknown[]
  readonly busy?: readonly unknown[]
}

/** How long a fingerprint verdict stays cached for one origin. */
const FINGERPRINT_TTL_MS = 60_000

/** One origin's cached fingerprint verdict and its expiry. */
interface FingerprintCache {
  readonly verdicts: Map<string, { readonly ok: boolean; readonly until: number }>
}

const fingerprintCache: FingerprintCache = { verdicts: new Map() }

/** Test seam: clear the module-level fingerprint cache. */
export function resetFingerprintCache(): void {
  fingerprintCache.verdicts.clear()
}

/**
 * Whether a models listing carries the SLR Runtime fingerprint: an entry
 * marked `owned_by: "slrcpp"` that also reports a loaded/unloaded status —
 * no other OpenAI-compatible server ships that pair.
 * @param body - the parsed listing body, as far as it parsed.
 * @returns whether the fingerprint is present.
 */
function listingEntries(body: unknown): readonly unknown[] {
  if (typeof body !== 'object' || body === null) return []
  const data = (body as ModelsListWire).data
  return Array.isArray(data) ? data : []
}

function isEntry(value: unknown): value is ModelEntryWire {
  return typeof value === 'object' && value !== null
}

function isSlrListing(body: unknown): boolean {
  return listingEntries(body).some(entry =>
    isEntry(entry)
    && entry.owned_by === 'slrcpp'
    && entry.status !== undefined
    && (entry.status.value === 'loaded' || entry.status.value === 'unloaded'))
}

/**
 * Whether the model id names a model the runtime's registry knows (the
 * listing's ids are the GGUF file names, exactly what the harness sends).
 * @param body - the parsed listing body.
 * @param modelId - the model id the session is running on.
 * @returns whether the listing names the model.
 */
function listsModel(body: unknown, modelId: string): boolean {
  return listingEntries(body).some(entry => isEntry(entry) && entry.id === modelId)
}

/**
 * Probe one endpoint's `/v1/models` for the SLR fingerprint and the model.
 * A verdict is cached per origin for {@link FINGERPRINT_TTL_MS}, so a session
 * that never leaves SLR pays one probe a minute, and a non-SLR endpoint (a
 * cloud gateway that happens to sit on a loopback address, say) is probed
 * once a minute at most.
 * @param modelsUrl - the complete models listing URL (`{baseURL}/models`).
 * @param modelId - the model id the session is running on.
 * @param signal - cancellation for the probe.
 * @param now - the clock seam.
 * @returns whether the endpoint is an SLR Runtime serving this model.
 */
export async function probeSlrEndpoint(
  modelsUrl: string,
  modelId: string,
  signal: AbortSignal,
  now: () => number = Date.now,
): Promise<boolean> {
  const cacheKey = `${modelsUrl}\n${modelId}`
  const cached = fingerprintCache.verdicts.get(cacheKey)
  if (cached !== undefined && cached.until > now()) return cached.ok
  let ok = false
  try {
    const response = await fetch(modelsUrl, { signal })
    if (response.ok) {
      const body: unknown = await response.json()
      ok = isSlrListing(body) && listsModel(body, modelId)
    }
  } catch {
    ok = false
  }
  fingerprintCache.verdicts.set(cacheKey, { ok, until: now() + FINGERPRINT_TTL_MS })
  return ok
}

/** One entry of the runtime's memory answer, narrowed to what this reads. */
interface MemoryEntryWire {
  readonly id?: unknown
  readonly loaded?: unknown
  readonly vramMiB?: unknown
  readonly ramMiB?: unknown
}

/** The wire shape of the runtime's memory answer. */
interface MemoryAnswerWire {
  readonly models?: unknown
}

/** Whether an unknown answer row is a memory entry this module reads. */
function isMemoryEntry(value: unknown): value is MemoryEntryWire {
  return typeof value === 'object' && value !== null
}

/**
 * The measured memory state of one model, in megabytes. A `loaded: false`
 * answer is a measurement (the runtime knows the model is down; an unload
 * has nothing to free) — `undefined` is the unknown case (the runtime
 * predates the route, the read failed, or the body is malformed).
 */
export interface ModelMemory {
  /** The runtime reports the model's child as up. */
  readonly loaded: boolean
  /** VRAM the child holds (the devices' `self` sum); 0 while unloaded. */
  readonly vramMb: number
  /** System RAM the child holds (the Host row's `self`); 0 while unloaded. */
  readonly ramMb: number
}

/**
 * Read one model's measured memory state: `GET /memory?model=…`, served
 * since SLR Translator v3.094. A known-but-unloaded model is measured too
 * (`loaded: false`, zero footprint) — the runtime explicitly distinguishes
 * it from loaded. Everything else — an older runtime's 404/501, a malformed
 * body, an unreachable endpoint — reads as unknown (`undefined`): the
 * callers fall back to their class-based judgments, never to estimates.
 * @param origin - the runtime's origin.
 * @param modelId - the model id to measure.
 * @param signal - cancellation shared with the command's own.
 * @returns the measurement, or undefined when the runtime does not answer usefully.
 */
export async function fetchModelMemory(
  origin: string,
  modelId: string,
  signal: AbortSignal,
): Promise<ModelMemory | undefined> {
  let answer: MemoryAnswerWire
  try {
    const response = await fetch(`${origin}/memory?model=${encodeURIComponent(modelId)}`, { signal })
    if (!response.ok) return undefined
    answer = await response.json() as MemoryAnswerWire
  } catch {
    return undefined
  }
  const models = Array.isArray(answer.models) ? answer.models : []
  const entry = models.find(isMemoryEntry)
  if (entry === undefined || entry.id !== modelId) return undefined
  if (entry.loaded === false) return { loaded: false, vramMb: 0, ramMb: 0 }
  const vramMb = entry.vramMiB
  const ramMb = entry.ramMiB
  if (typeof vramMb !== 'number' || !Number.isFinite(vramMb)
    || typeof ramMb !== 'number' || !Number.isFinite(ramMb)) return undefined
  return { loaded: true, vramMb, ramMb }
}

/** The outcome of one unload attempt. */
export interface UnloadOutcome {
  /** Whether the model's process is gone and its memory is free. */
  readonly ok: boolean
  /** What happened, for the model-facing marker when {@link UnloadOutcome.ok} is false. */
  readonly detail: string
}

/** The poll cadence while the model answers busy. */
const BUSY_POLL_MS = 500

/**
 * Unload one model: `POST /unload` naming it, then — while the runtime
 * reports the model busy with a request in flight — poll until the wait cap.
 * The call returns only after the model's process is gone, so a settled `ok`
 * means the memory is genuinely free. A capped wait, an unknown model, or an
 * unreachable runtime is a `false` outcome with a short reason; the command
 * proceeds either way.
 * @param origin - the runtime's origin (`http://127.0.0.1:1234`).
 * @param modelId - the model id to unload.
 * @param options - the busy-wait cap and cancellation.
 * @param signal - cancellation shared with the command's own signal.
 * @returns the outcome.
 */
export async function unloadSlrModel(
  origin: string,
  modelId: string,
  options: { readonly busyWaitMs: number },
  signal: AbortSignal,
): Promise<UnloadOutcome> {
  const deadline = Date.now() + options.busyWaitMs
  for (;;) {
    signal.throwIfAborted()
    let answer: UnloadAnswerWire
    try {
      const response = await fetch(`${origin}/unload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal,
      })
      if (response.status === 404) {
        return { ok: false, detail: `the runtime does not serve a model named ${modelId}` }
      }
      if (!response.ok) {
        return { ok: false, detail: `the runtime answered ${String(response.status)}` }
      }
      answer = await response.json() as UnloadAnswerWire
    } catch (error) {
      return { ok: false, detail: `the runtime is unreachable (${error instanceof Error ? error.message : String(error)})` }
    }
    const busy = Array.isArray(answer.busy) && answer.busy.length > 0
    // Not busy: unloaded, or already unloaded (a concurrent unload won the
    // race, say) — the memory this command wants is free either way.
    if (!busy) return { ok: true, detail: '' }
    if (Date.now() >= deadline) {
      return { ok: false, detail: 'the model stayed busy with another request' }
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, BUSY_POLL_MS)
      if (typeof timer.unref === 'function') timer.unref()
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
  }
}
