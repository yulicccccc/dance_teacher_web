import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PracticeActivityLease } from './practiceActivity'

function response(acknowledged = true, requested = true, recording = true): Response {
  return { ok: true, json: async () => ({
    ok: true, pauseRequested: requested, pauseAcknowledged: acknowledged,
    recordingProtectionActive: recording,
  }) } as Response
}

describe('PracticeActivityLease', () => {
  const leases: PracticeActivityLease[] = []
  const makeLease = (options: ConstructorParameters<typeof PracticeActivityLease>[0]) => {
    const lease = new PracticeActivityLease(options)
    leases.push(lease)
    return lease
  }

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(async () => {
    leases.splice(0).forEach((lease) => lease.dispose())
    await vi.runOnlyPendingTimersAsync()
    vi.useRealTimers()
  })

  it('does not touch the network when disabled', async () => {
    const fetcher = vi.fn()
    const lease = makeLease({ enabled: false, fetcher })
    await lease.acquireAndWait()
    await lease.renew()
    await lease.release()
    lease.dispose()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('waits for actual pause ACK, uses one client identity and renews', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(false)).mockResolvedValue(response())
    const lease = makeLease({ enabled: true, clientId: 'test-panel', fetcher })
    let ready = false
    const acquired = lease.acquireAndWait().then(() => { ready = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    await acquired
    expect(ready).toBe(true)
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ clientId: 'test-panel', busy: true, recording: false })
    await vi.advanceTimersByTimeAsync(7800)
    expect(fetcher).toHaveBeenCalledTimes(3)
    await lease.release()
    expect(JSON.parse(fetcher.mock.calls[fetcher.mock.calls.length - 1][1].body)).toEqual({ clientId: 'test-panel', busy: false, recording: false })
    const count = fetcher.mock.calls.length
    await vi.advanceTimersByTimeAsync(40000)
    expect(fetcher).toHaveBeenCalledTimes(count)
  })

  it('rejects missing ACK after a bounded deadline', async () => {
    const fetcher = vi.fn().mockResolvedValue(response(false))
    const lease = makeLease({ enabled: true, fetcher })
    const failed = expect(lease.acquireAndWait()).rejects.toThrow('暂停超时')
    await vi.advanceTimersByTimeAsync(10000)
    await failed
    await lease.release()
  })

  it('does not accept malformed or failed responses', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) })
      .mockResolvedValue(response())
    const lease = makeLease({ enabled: true, fetcher })
    await expect(lease.acquireAndWait()).rejects.toThrow('503')
    await expect(lease.acquireAndWait()).rejects.toThrow('响应无效')
  })

  it('bounds a hanging fetch and aborts it', async () => {
    const fetcher = vi.fn().mockImplementation(() => new Promise(() => undefined))
    const lease = makeLease({ enabled: true, fetcher })
    const failed = expect(lease.acquireAndWait()).rejects.toThrow('请求超时')
    await vi.advanceTimersByTimeAsync(2000)
    await failed
    expect((fetcher.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true)
  })

  it('cancels an individual pending start without releasing the preview lease', async () => {
    const fetcher = vi.fn().mockResolvedValue(response(false))
    const lease = makeLease({ enabled: true, fetcher })
    const controller = new AbortController()
    const cancelled = expect(lease.acquireAndWait(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await cancelled
    expect(fetcher.mock.calls.every(([, options]) => JSON.parse(options.body).busy)).toBe(true)
    await lease.release()
  })

  it('disposal cancels waiting starts and never starts renewal after close', async () => {
    const fetcher = vi.fn().mockResolvedValue(response(false))
    const lease = makeLease({ enabled: true, fetcher })
    const cancelled = expect(lease.acquireAndWait()).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    lease.dispose()
    await cancelled
    await vi.advanceTimersByTimeAsync(0)
    expect(JSON.parse(fetcher.mock.calls[fetcher.mock.calls.length - 1][1].body).busy).toBe(false)
    const count = fetcher.mock.calls.length
    await vi.advanceTimersByTimeAsync(30000)
    expect(fetcher).toHaveBeenCalledTimes(count)
    await expect(lease.acquireAndWait()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('reports a renewal failure and retries before the 30-second expiry', async () => {
    const onRenewalError = vi.fn()
    const fetcher = vi.fn().mockResolvedValueOnce(response())
      .mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue(response())
    const lease = makeLease({ enabled: true, fetcher, onRenewalError })
    await lease.acquireAndWait()
    await vi.advanceTimersByTimeAsync(8000)
    expect(onRenewalError).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('different scopes and same-role instances all get independent IDs', () => {
    const first = makeLease({ enabled: false, storageKey: 'comparison-test' })
    const second = makeLease({ enabled: false, storageKey: 'practice-test' })
    expect(first.clientId).not.toBe(second.clientId)
    expect(makeLease({ enabled: false, storageKey: 'comparison-test' }).clientId).not.toBe(first.clientId)
  })

  it('ignores inherited sessionStorage IDs and always gives a fresh instance identity', () => {
    const roleKey = 'copied-comparison-test'
    sessionStorage.setItem(roleKey, 'inherited-other-tab-id')
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    try {
      const original = makeLease({ enabled: false, storageKey: roleKey })
      const copied = makeLease({ enabled: false, storageKey: roleKey })
      expect(original.clientId).not.toBe('inherited-other-tab-id')
      expect(copied.clientId).not.toBe('inherited-other-tab-id')
      expect(copied.clientId).not.toBe(original.clientId)
      expect(getItem).not.toHaveBeenCalled()
      expect(setItem).not.toHaveBeenCalled()
    } finally {
      getItem.mockRestore()
      setItem.mockRestore()
      sessionStorage.removeItem(roleKey)
    }
  })

  it('preserves an explicitly supplied clientId for diagnostic tests', () => {
    const lease = makeLease({ enabled: false, clientId: 'explicit-diagnostic-id' })
    expect(lease.clientId).toBe('explicit-diagnostic-id')
  })

  it('requires sticky ACK for recording and renews without downgrading it', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response(true, true, false))
      .mockResolvedValue(response())
    const lease = makeLease({ enabled: true, fetcher })
    let ready = false
    const acquired = lease.acquireAndWait(undefined, true).then(() => { ready = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    await acquired
    await vi.advanceTimersByTimeAsync(7800)
    expect(fetcher.mock.calls.every(([, options]) => JSON.parse(options.body).recording)).toBe(true)
    await lease.endRecording()
    expect(JSON.parse(fetcher.mock.calls[fetcher.mock.calls.length - 1][1].body)).toMatchObject({ busy: true, recording: false })
  })

  it('does not issue a deferred recording upgrade after release', async () => {
    let resolve!: (value: Response) => void
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done }))
      .mockResolvedValue(response())
    const lease = makeLease({ enabled: true, fetcher })
    const preview = expect(lease.acquireAndWait()).rejects.toMatchObject({ name: 'AbortError' })
    const recording = expect(lease.acquireAndWait(undefined, true)).rejects.toMatchObject({ name: 'AbortError' })
    const released = lease.release()
    resolve(response())
    await Promise.all([preview, recording, released])
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ busy: false })
  })

  it('an old same-role instance late release cannot delete a new recording lease', async () => {
    const activeClients = new Set<string>()
    let oldId = ''
    let acknowledgeOld!: (value: Response) => void
    const fetcher = vi.fn().mockImplementation(async (_url, options: RequestInit) => {
      const body = JSON.parse(options.body as string)
      if (body.busy) activeClients.add(body.clientId)
      else activeClients.delete(body.clientId)
      if (body.clientId === oldId && body.busy) {
        return new Promise<Response>((resolve) => { acknowledgeOld = resolve })
      }
      return response()
    })
    const old = makeLease({ enabled: true, storageKey: 'same-comparison', fetcher })
    oldId = old.clientId
    const cancelled = expect(old.acquireAndWait(undefined, true)).rejects.toMatchObject({ name: 'AbortError' })
    const oldRelease = old.release()
    const next = makeLease({ enabled: true, storageKey: 'same-comparison', fetcher })
    await next.acquireAndWait(undefined, true)
    expect(activeClients.has(next.clientId)).toBe(true)
    acknowledgeOld(response())
    await Promise.all([cancelled, oldRelease])
    expect(old.clientId).not.toBe(next.clientId)
    expect(activeClients.has(old.clientId)).toBe(false)
    expect(activeClients.has(next.clientId)).toBe(true)
    expect(JSON.parse(fetcher.mock.calls[fetcher.mock.calls.length - 1][1].body))
      .toMatchObject({ clientId: old.clientId, busy: false })
  })

  it('serializes an old same-instance release before a fresh sticky acquisition', async () => {
    let finishRelease!: (value: Response) => void
    const fetcher = vi.fn().mockImplementation(async (_url, options: RequestInit) => {
      const body = JSON.parse(options.body as string)
      if (!body.busy) return new Promise<Response>((resolve) => { finishRelease = resolve })
      return response()
    })
    const lease = makeLease({ enabled: true, fetcher })
    await lease.acquireAndWait()
    const released = lease.release()
    await vi.advanceTimersByTimeAsync(0)
    let ready = false
    const acquired = lease.acquireAndWait(undefined, true).then(() => { ready = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(2)
    finishRelease(response())
    await Promise.all([released, acquired])
    expect(JSON.parse(fetcher.mock.calls[2][1].body)).toMatchObject({ busy: true, recording: true })
    expect(ready).toBe(true)
    fetcher.mockResolvedValue(response())
  })
})
