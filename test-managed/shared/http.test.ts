import { afterEach, describe, expect, it, vi } from 'vitest'
import { timeoutSignal, withTimeout } from '../../src/http'

// `AbortSignal.timeout` kept its timer after a finished request, and each Durable Object eviction in the Worker
// tests waited 8〜10 s for it. The replacement must stop its timer when the work settles and still time out.
describe('withTimeout', () => {
  afterEach(() => vi.useRealTimers())

  it('stops its timer once the work has finished', async () => {
    vi.useFakeTimers()
    let seen: AbortSignal | undefined
    await expect(
      withTimeout(10000, async signal => {
        seen = signal
        return 'done'
      }),
    ).resolves.toBe('done')
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10000)
    expect(seen?.aborted).toBe(false)
  })

  it('stops its timer when the work fails', async () => {
    vi.useFakeTimers()
    await expect(withTimeout(10000, async () => Promise.reject(new Error('provider')))).rejects.toThrow('provider')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('aborts work that runs over with a TimeoutError, as AbortSignal.timeout does', async () => {
    vi.useFakeTimers()
    const running = withTimeout(
      8000,
      signal =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    )
    const settled = expect(running).rejects.toMatchObject({ name: 'TimeoutError' })
    vi.advanceTimersByTime(8000)
    await settled
    expect(vi.getTimerCount()).toBe(0)
  })

  it('lets a caller that reads the body elsewhere clear the same timer', () => {
    vi.useFakeTimers()
    const { signal, clear } = timeoutSignal(8000)
    expect(vi.getTimerCount()).toBe(1)
    clear()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(8000)
    expect(signal.aborted).toBe(false)
  })
})
