/**
 * A `fetch` that aborts the request `timeoutMs` after it started, whether it is still waiting for the headers or for the body (the timer
 * stops once the body is read). `AbortSignal.timeout` is not used: Safari before 16 lacks it. A failure to get a complete answer throws
 * a `NoAnswerError`; an HTTP error status is left to the caller.
 */
export class NoAnswerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoAnswerError'
  }
}

export function deadlineFetch(timeoutMs: number, fetchImpl: typeof fetch = fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const lost = (error: unknown) =>
      new NoAnswerError(controller.signal.aborted ? `no complete answer within ${Math.round(timeoutMs / 1000)} s` : `no answer: ${error instanceof Error ? error.message : String(error)}`)
    let response: Response
    try {
      response = await fetchImpl(input, { ...init, signal: controller.signal })
    } catch (error) {
      clearTimeout(timer)
      throw lost(error)
    }
    // The body is read through these; the deadline runs until one of them is done.
    for (const method of ['json', 'text', 'arrayBuffer', 'blob'] as const) {
      const read = response[method].bind(response) as () => Promise<unknown>
      Object.defineProperty(response, method, {
        value: async () => {
          try {
            return await read()
          } catch (error) {
            throw controller.signal.aborted || error instanceof TypeError ? lost(error) : error
          } finally {
            clearTimeout(timer)
          }
        },
      })
    }
    return response
  }) as typeof fetch
}
