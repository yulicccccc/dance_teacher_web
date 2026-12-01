interface ActivityAcknowledgement {
  ok: boolean
  pauseRequested: boolean
  pauseAcknowledged: boolean
  recordingProtectionActive?: boolean
}

interface Options {
  enabled: boolean
  clientId?: string
  /** Optional readable role prefix only; identities are unique per lease instance. */
  storageKey?: string
  fetcher?: typeof fetch
  onRenewalError?: (error: Error) => void
}

function cancelled(): Error {
  return new DOMException('Practice activity cancelled', 'AbortError')
}

function panelClientId(roleKey: string): string {
  const generated = globalThis.crypto?.randomUUID?.() ??
    `practice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  // Neither copied tabs nor rapid same-role remounts may inherit an identity:
  // an old instance's late release must not clear a new instance's protection.
  // Sticky protection stranded by a crash/reload stays fail-closed; restart the
  // local app/backend to recover it, rather than auto-clearing an unknown owner.
  const prefix = roleKey.replace(/[^a-zA-Z0-9_-]/g, '-').slice(-20)
  return `${prefix || 'practice'}-${generated}`.slice(0, 64)
}

/** Per-instance protection, not a playback clock. Ordinary busy leases last 30 s. */
export class PracticeActivityLease {
  readonly clientId: string
  private readonly enabled: boolean
  private readonly fetcher: typeof fetch
  private readonly onRenewalError?: (error: Error) => void
  private active = false
  private disposed = false
  private recording = false
  private generation = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private request: AbortController | null = null
  private pending: Promise<ActivityAcknowledgement> | null = null
  private releasing: Promise<void> | null = null
  private pendingRecording = false
  private waiters = new Set<AbortController>()

  constructor({ enabled, clientId, storageKey = 'dance-teacher:stem-activity:comparison:v1', fetcher, onRenewalError }: Options) {
    this.enabled = enabled
    this.clientId = clientId ?? panelClientId(storageKey)
    this.fetcher = fetcher ?? ((...args) => fetch(...args))
    this.onRenewalError = onRenewalError
  }

  private async post(busy: boolean, recording = false): Promise<ActivityAcknowledgement> {
    const controller = new AbortController()
    if (busy) this.request = controller
    let timeout: ReturnType<typeof setTimeout> | undefined
    // Race as well as abort: a broken fetch implementation must not hold the
    // record button forever. Native fetch observes AbortSignal too.
    const timedOut = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort()
        reject(new Error('分轨任务保护请求超时，请保持本地服务运行后重试。'))
      }, 2000)
    })
    try {
      return await Promise.race([
        this.fetcher('/api/v1/stems/activity', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId: this.clientId, busy, recording }),
          signal: controller.signal,
          keepalive: !busy,
        }).then(async (response) => {
          if (!response.ok) throw new Error(`分轨任务保护请求失败（${response.status}）。`)
          const acknowledgement = await response.json() as ActivityAcknowledgement
          if (acknowledgement.ok !== true ||
              typeof acknowledgement.pauseRequested !== 'boolean' ||
              typeof acknowledgement.pauseAcknowledged !== 'boolean') {
            throw new Error('分轨任务保护响应无效，请重试。')
          }
          return acknowledgement
        }),
        timedOut,
      ])
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      if (this.request === controller) this.request = null
    }
  }

  private busyRequest(): Promise<ActivityAcknowledgement> {
    if (!this.active || this.disposed) return Promise.reject(cancelled())
    if (this.releasing) {
      const generation = this.generation
      return this.releasing.then(() => {
        if (generation !== this.generation) throw cancelled()
        return this.busyRequest()
      })
    }
    if (this.pending && this.pendingRecording !== this.recording) {
      // Never treat a preview request's ACK as a sticky recording ACK.
      const generation = this.generation
      return this.pending.catch(() => undefined).then(() => {
        if (generation !== this.generation) throw cancelled()
        return this.busyRequest()
      })
    }
    if (!this.pending) {
      const request = this.post(true, this.recording)
      this.pendingRecording = this.recording
      this.pending = request
      void request.finally(() => {
        if (this.pending === request) this.pending = null
      }).catch(() => undefined)
    }
    return this.pending
  }

  private schedule(delay = 8000): void {
    if (this.timer !== null) clearTimeout(this.timer)
    if (!this.active || this.disposed) return
    const generation = this.generation
    this.timer = setTimeout(() => {
      this.timer = null
      void this.renew().then(() => {
        if (generation === this.generation) this.schedule()
      }).catch((error: Error) => {
        if (generation !== this.generation || this.disposed) return
        this.onRenewalError?.(error)
        // Keep trying to protect the preview after a recording has stopped.
        // We do not claim safety beyond the last acknowledged 30 s lease.
        this.schedule(1000)
      })
    }, delay)
  }

  async renew(): Promise<void> {
    if (!this.enabled) return
    if (!this.active || this.disposed) throw cancelled()
    const acknowledgement = await this.busyRequest()
    if (!acknowledgement.pauseRequested || !acknowledgement.pauseAcknowledged) {
      throw new Error('后台分轨任务尚未确认暂停，本次录制不能安全继续。')
    }
    if (this.recording && acknowledgement.recordingProtectionActive !== true) {
      throw new Error('后台尚未确认持续录制保护，请升级本地服务后重试。')
    }
  }

  async acquireAndWait(signal?: AbortSignal, recording = false): Promise<void> {
    if (!this.enabled) return
    if (this.disposed || signal?.aborted) throw cancelled()
    this.active = true
    if (recording) this.recording = true
    this.schedule()
    const generation = this.generation
    const waiter = new AbortController()
    this.waiters.add(waiter)
    const abort = () => waiter.abort()
    signal?.addEventListener('abort', abort, { once: true })
    let deadline: ReturnType<typeof setTimeout> | undefined
    let sleep: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      abortListener = () => reject(cancelled())
      waiter.signal.addEventListener('abort', abortListener, { once: true })
    })
    const expired = new Promise<never>((_, reject) => {
      deadline = setTimeout(() => reject(new Error('等待后台分轨任务暂停超时，本次未开始录制，请重试。')), 10000)
    })
    try {
      while (!this.disposed && generation === this.generation && !waiter.signal.aborted) {
        const acknowledgement = await Promise.race([this.busyRequest(), aborted, expired])
        if (this.disposed || generation !== this.generation || waiter.signal.aborted) throw cancelled()
        if (acknowledgement.pauseRequested && acknowledgement.pauseAcknowledged &&
            (!recording || acknowledgement.recordingProtectionActive === true)) return
        await Promise.race([
          new Promise<void>((resolve) => { sleep = setTimeout(resolve, 200) }),
          aborted,
          expired,
        ])
      }
      throw cancelled()
    } finally {
      if (deadline !== undefined) clearTimeout(deadline)
      if (sleep !== undefined) clearTimeout(sleep)
      if (abortListener) waiter.signal.removeEventListener('abort', abortListener)
      signal?.removeEventListener('abort', abort)
      this.waiters.delete(waiter)
    }
  }

  /** Explicitly release sticky recording protection, retaining the preview lease. */
  async endRecording(): Promise<void> {
    if (!this.enabled || !this.active || this.disposed || !this.recording) return
    this.recording = false
    await this.busyRequest().catch(() => undefined)
  }

  async release(): Promise<void> {
    const wasActive = this.active
    this.active = false
    this.recording = false
    this.generation += 1
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    for (const waiter of this.waiters) waiter.abort()
    const pending = this.pending
    this.request?.abort()
    this.pending = null
    if (!this.enabled || !wasActive) return
    // Best effort on close. Ordinary leases expire; an unreleased recording
    // lease stays fail-closed until the local backend is restarted.
    const previousRelease = this.releasing
    const release = (async () => {
      await previousRelease
      await pending?.catch(() => undefined)
      await this.post(false).catch(() => undefined)
    })()
    this.releasing = release
    try { await release } finally {
      if (this.releasing === release) this.releasing = null
    }
  }

  dispose(): void {
    this.disposed = true
    void this.release()
  }
}
