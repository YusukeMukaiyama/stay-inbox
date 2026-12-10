export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`body exceeds ${limit} bytes`)
    this.name = 'BodyTooLargeError'
  }
}

/**
 * `AbortSignal.timeout` keeps its timer for the whole period after the request has finished, and a Durable Object
 * cannot be evicted before it fires: each eviction in the Worker tests waited 10 s for a finished Gmail request. This
 * timer stops when `run` settles. A request that runs over still fails with a `TimeoutError`.
 */
export async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { signal, clear } = timeoutSignal(ms)
  try {
    return await run(signal)
  } finally {
    clear()
  }
}
/** The same timeout for a caller that finishes reading a response elsewhere and then calls `clear`. */
export function timeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    ms,
  )
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

/** Content-Lengthが無い場合も、streamを上限で打ち切ってWorkerのメモリを守る。 */
export async function readTextLimited(message: Request | Response, maxBytes: number): Promise<string> {
  const rawLength = message.headers.get('content-length')
  if (rawLength) {
    const declared = Number(rawLength)
    if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError(maxBytes)
  }
  if (!message.body) return ''

  const reader = message.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        // cancel自体の失敗で、本来返すべきサイズ超過エラーを上書きしない。
        await reader.cancel('body_too_large').catch(() => undefined)
        throw new BodyTooLargeError(maxBytes)
      }
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally {
    reader.releaseLock()
  }
}

export async function readJsonLimited(message: Request | Response, maxBytes: number): Promise<unknown> {
  return JSON.parse(await readTextLimited(message, maxBytes)) as unknown
}
