/**
 * The WebDriver BiDi client, over the Node's own WebSocket. One connection
 * per driver; requests go out numbered, replies come back matched by
 * number, and events fan out to their subscribers. Nothing here knows about
 * pages: the calls are the protocol's, the transport is the WebSocket's.
 * @module
 */

/** A refusal of the remote end, as the protocol words it. */
export class BiDiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'BiDiError'
  }
}

/** One event subscription: the event's method and what to do with its parameters. */
type Handler = (params: Record<string, unknown>) => void

/** A request that is waiting for its reply. */
interface Waiting {
  resolve: (result: Record<string, unknown>) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
}

/**
 * One BiDi connection. `session.new` is the caller's business — some flows
 * (the status probe) want the socket without a session.
 */
export class BiDi {
  private serial = 0
  private readonly pending = new Map<number, Waiting>()
  private readonly handlers = new Map<string, Handler[]>()
  private broken: string | undefined

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event: MessageEvent) => { this.lines(String(event.data)) })
    ws.addEventListener('close', (event: CloseEvent) => {
      this.broken = `the browser closed the connection (code ${event.code})`
      for (const waiting of this.pending.values()) {
        clearTimeout(waiting.timer)
        waiting.reject(new BiDiError('connection closed', this.broken))
      }
      this.pending.clear()
    })
  }

  /**
   * Opens the socket to a browser's BiDi endpoint.
   * @param url - the `ws://` endpoint the browser printed, `/session` included.
   * @param timeoutMs - how long the handshake may take.
   * @returns the open connection.
   */
  static async connect(url: string, timeoutMs = 10_000): Promise<BiDi> {
    const ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* never opened */ }
        reject(new Error(`the browser's debugging endpoint did not answer within ${timeoutMs} ms`))
      }, timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`the browser refused the connection to ${url}`)) }, { once: true })
    })
    return new BiDi(ws)
  }

  /**
   * Sends one protocol call and waits for its reply.
   * @param method - the call's method, `browsingContext.create` and its kin.
   * @param params - the call's parameters.
   * @param timeoutMs - how long the browser may take.
   * @returns the reply's result.
   */
  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    if (this.broken !== undefined) return Promise.reject(new BiDiError('connection closed', this.broken))
    const id = ++this.serial
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        /* v8 ignore next 1 -- a timer that fires after the reply raced it removes nobody. */
        if (this.pending.delete(id)) reject(new BiDiError('timeout', `${method} did not answer within ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  /**
   * Subscribes to one event of the session.
   * @param event - the event's method, `browsingContext.domContentLoaded` and its kin.
   * @param handler - what to do with its parameters.
   * @returns nothing; the subscription lives with the connection.
   */
  on(event: string, handler: Handler): void {
    const known = this.handlers.get(event)
    if (known !== undefined) known.push(handler)
    else this.handlers.set(event, [handler])
  }

  /**
   * Evaluates one script in a browsing context and takes its value.
   * @param context - the browsing context to evaluate in.
   * @param expression - the script, as an expression whose value is a JSON string.
   * @param timeoutMs - how long the browser may take.
   * @returns the value the expression's JSON string carried; undefined when it returned nothing.
   */
  async evaluate(context: string, expression: string, timeoutMs = 30_000): Promise<unknown> {
    const remote = await this.send('script.evaluate', {
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: 'none',
    }, timeoutMs)
    // Some browsers wrap the value in an evaluation result; some answer with
    // the value itself. Both end at the value, and a thrown script is an error.
    const inner = remote['type'] === 'success' && remote['result'] !== null && typeof remote['result'] === 'object' && !Array.isArray(remote['result'])
      ? remote['result'] as Record<string, unknown>
      : remote
    const kind = inner['type']
    if (kind === 'exception') {
      const details = inner['exceptionDetails']
      const text = details !== null && typeof details === 'object' ? (details as Record<string, unknown>)['text'] : undefined
      throw new BiDiError('script error', `the page threw: ${typeof text === 'string' ? text : 'unknown error'}`)
    }
    return kind === 'undefined' || kind === 'null' ? undefined : inner['value']
  }

  /**
   * Closes the connection; whatever the browser still runs is its own.
   * @returns when the socket is closed.
   */
  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) resolve()
      else this.ws.addEventListener('close', () => { resolve() }, { once: true })
    })
    try { this.ws.close() } catch { /* already closing */ }
    await Promise.race([closed, new Promise((resolve) => { setTimeout(resolve, 1000) })])
  }

  /** How the connection ended, when it has. */
  get dead(): string | undefined {
    return this.broken
  }

  /** Reads one message from the socket: a reply to a waiting call, or an event. */
  private lines(text: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const message = parsed as Record<string, unknown>
    if (message['type'] === 'event') {
      const method = message['method']
      const params: unknown = message['params']
      if (typeof method !== 'string' || params === null || typeof params !== 'object' || Array.isArray(params)) return
      const fields = params as Record<string, unknown>
      for (const handler of this.handlers.get(method) ?? []) handler(fields)
      return
    }
    const id = message['id']
    if (typeof id !== 'number' || !Number.isInteger(id)) return
    const waiting = this.pending.get(id)
    if (waiting === undefined) return
    this.pending.delete(id)
    clearTimeout(waiting.timer)
    if (message['type'] === 'success') {
      const result: unknown = message['result']
      if (result === null || typeof result !== 'object' || Array.isArray(result)) {
        waiting.reject(new BiDiError('malformed result', 'the reply carries no result object'))
        return
      }
      waiting.resolve(result as Record<string, unknown>)
      return
    }
    if (message['type'] === 'error') {
      const code = message['error']
      const reason = message['message']
      if (typeof code !== 'string' || typeof reason !== 'string') {
        waiting.reject(new BiDiError('malformed error', 'the refusal carries no code or reason'))
        return
      }
      waiting.reject(new BiDiError(code, reason))
      return
    }
    waiting.reject(new BiDiError('malformed message', 'the reply carries no verdict'))
  }
}
