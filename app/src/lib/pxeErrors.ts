/**
 * The PXE serialises its work in an operation queue whose error handler reads `error.name`: a dependency that rejects with `null` (or any
 * other non-`Error`) crashes that handler with "null is not an object (evaluating 'e.name')" and the real failure is lost. This wraps the
 * queue's three entry points (the sync with the node, the anchor block read and the operation itself) so such a rejection becomes an
 * `Error` naming the stage, the value and what the PXE was doing. Errors pass through untouched.
 */

/** A value somebody threw, in words: `null`, `undefined`, a string or an object are not `Error`s and carry no stack. */
function describeThrown(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  try {
    const json = JSON.stringify(value)
    return `${typeof value} ${Object.prototype.toString.call(value)}${json === undefined ? '' : ` ${json.slice(0, 200)}`}`
  } catch {
    return String(value)
  }
}

export function nameNonErrorRejections(wallet: unknown) {
  const queue = (wallet as { pxe?: { operationQueue?: any } })?.pxe?.operationQueue
  if (!queue?.runSynced || !queue.synchronizer?.sync || !queue.anchorBlockStore?.getBlockHeader) {
    console.warn('The PXE operation queue has another shape; non-Error rejections are not named')
    return
  }
  const asError = (value: unknown, stage: string, context?: () => string[]) => {
    if (value instanceof Error) return value
    let doing = ''
    try {
      doing = context?.().join(' | ') ?? ''
    } catch {
      doing = ''
    }
    return new Error(`The PXE ${stage} rejected with ${describeThrown(value)}${doing ? ` (${doing.slice(0, 300)})` : ''}`)
  }
  const wrap = (owner: any, method: string, stage: string) => {
    const original = owner[method].bind(owner)
    owner[method] = async (...args: unknown[]) => {
      try {
        return await original(...args)
      } catch (error) {
        throw asError(error, stage)
      }
    }
  }
  wrap(queue.synchronizer, 'sync', 'sync with the node')
  wrap(queue.anchorBlockStore, 'getBlockHeader', 'anchor block read')
  const runSynced = queue.runSynced.bind(queue)
  queue.runSynced = (fn: (...args: unknown[]) => Promise<unknown>, options?: { errorContext?: () => string[] }) =>
    runSynced(async (...args: unknown[]) => {
      try {
        return await fn(...args)
      } catch (error) {
        throw asError(error, 'operation', options?.errorContext)
      }
    }, options)
}
