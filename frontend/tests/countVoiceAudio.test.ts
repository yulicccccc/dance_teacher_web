import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('shared count-command audio bus', () => {
  const output = { name: 'speakers' }
  const mixedTrack = {
    kind: 'audio',
    id: 'count-mix',
    stop: vi.fn(),
  } as unknown as MediaStreamTrack
  const mixedStream = { getAudioTracks: () => [mixedTrack] }
  const mixedDestination = { stream: mixedStream }
  const recordingTrack = {
    kind: 'audio',
    id: 'delayed-recording',
    stop: vi.fn(),
  } as unknown as MediaStreamTrack
  const recordingDestination = {
    stream: { getAudioTracks: () => [recordingTrack] },
  }
  const countSource = {
    buffer: null as AudioBuffer | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  }
  const countGain = {
    gain: {
      value: 1,
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
  }
  const oscillator = {
    type: 'sine' as OscillatorType,
    frequency: {
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  }
  const teacherSource = {
    connect: vi.fn(),
    disconnect: vi.fn(),
  }
  const delayedBusSource = {
    connect: vi.fn(),
    disconnect: vi.fn(),
  }
  const delayNode = {
    delayTime: { value: 0 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  }
  const context = {
    state: 'running',
    currentTime: 10,
    destination: output,
    resume: vi.fn().mockResolvedValue(undefined),
    createMediaStreamDestination: vi.fn(),
    createBufferSource: vi.fn(() => countSource),
    createGain: vi.fn(() => countGain),
    createOscillator: vi.fn(() => oscillator),
    createMediaStreamSource: vi.fn(),
    createDelay: vi.fn(() => delayNode),
    decodeAudioData: vi.fn().mockResolvedValue({ duration: 0.4 } as AudioBuffer),
    close: vi.fn().mockResolvedValue(undefined),
  }
  const AudioContextMock = vi.fn(() => context)
  const originalAudioContext = window.AudioContext
  const originalWebkitAudioContext = (
    window as unknown as { webkitAudioContext?: unknown }
  ).webkitAudioContext
  const originalFetch = globalThis.fetch

  function makeTeacherCapture() {
    const stopTeacherAudio = vi.fn()
    const stopTeacherVideo = vi.fn()
    const teacherTrack = {
      kind: 'audio',
      id: 'teacher',
      stop: stopTeacherAudio,
    } as unknown as MediaStreamTrack
    const teacherVideoTrack = {
      kind: 'video',
      id: 'teacher-video',
      stop: stopTeacherVideo,
    } as unknown as MediaStreamTrack
    const teacherStream = {
      getAudioTracks: () => [teacherTrack],
      getVideoTracks: () => [teacherVideoTrack],
      getTracks: () => [teacherTrack, teacherVideoTrack],
    } as MediaStream
    const captureStream = vi.fn(() => teacherStream)
    const teacherVideo = { captureStream } as unknown as HTMLVideoElement
    return {
      captureStream,
      stopTeacherAudio,
      stopTeacherVideo,
      teacherStream,
      teacherVideo,
    }
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    context.state = 'running'
    delayNode.delayTime.value = 0
    context.createMediaStreamDestination.mockReset()
    context.createMediaStreamDestination
      .mockImplementationOnce(() => mixedDestination)
      .mockImplementation(() => recordingDestination)
    context.createMediaStreamSource.mockReset()
    context.createMediaStreamSource.mockImplementation((stream) =>
      stream === mixedStream ? delayedBusSource : teacherSource,
    )
    context.createDelay.mockReset()
    context.createDelay.mockImplementation(() => delayNode)
    Object.defineProperty(window, 'AudioContext', {
      configurable: true,
      value: AudioContextMock,
    })
    Object.defineProperty(window, 'webkitAudioContext', {
      configurable: true,
      value: undefined,
    })
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(16)),
    }) as typeof fetch
  })

  afterEach(() => {
    vi.useRealTimers()
    Object.defineProperty(window, 'AudioContext', {
      configurable: true,
      value: originalAudioContext,
    })
    Object.defineProperty(window, 'webkitAudioContext', {
      configurable: true,
      value: originalWebkitAudioContext,
    })
    globalThis.fetch = originalFetch
  })

  it('applies one count volume to both the learner and recording destination', async () => {
    const { playCountVoice } = await import('../src/audio/countVoiceAudio')
    await playCountVoice(3, 1.75)

    expect(globalThis.fetch).toHaveBeenCalledWith('/voice-counts/3.wav')
    expect(context.createGain).toHaveBeenCalled()
    expect(countGain.gain.value).toBe(1.75)
    expect(countSource.connect).toHaveBeenCalledWith(countGain)
    expect(countGain.connect).toHaveBeenCalledWith(output)
    expect(countGain.connect).toHaveBeenCalledWith(mixedDestination)
    expect(countSource.start).toHaveBeenCalled()
  })

  it('keeps the zero-delay path on the original shared track without extra nodes', async () => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()

    const mix = await prepareComparisonAudio(capture.teacherVideo)

    expect(mix?.track).toBe(mixedTrack)
    expect(context.createMediaStreamDestination).toHaveBeenCalledTimes(1)
    expect(context.createMediaStreamSource).toHaveBeenCalledTimes(1)
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(
      capture.teacherStream,
    )
    expect(context.createDelay).not.toHaveBeenCalled()
    expect(teacherSource.connect).toHaveBeenCalledWith(mixedDestination)
    expect(capture.stopTeacherVideo).toHaveBeenCalledTimes(1)
    expect(capture.stopTeacherAudio).not.toHaveBeenCalled()

    mix?.cleanup()
    mix?.cleanup()
    expect(teacherSource.disconnect).toHaveBeenCalledTimes(1)
    expect(capture.stopTeacherAudio).toHaveBeenCalledTimes(1)
    expect(capture.stopTeacherVideo).toHaveBeenCalledTimes(1)
    expect(mixedTrack.stop).not.toHaveBeenCalled()
  })

  function makeLateCapture() {
    const tracks: MediaStreamTrack[] = []
    const stream = Object.assign(new EventTarget(), {
      getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
      getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
      getTracks: () => tracks,
    }) as unknown as MediaStream
    const teacherVideo = { captureStream: () => stream } as unknown as HTMLVideoElement
    const add = (kind: 'audio' | 'video') => {
      const track = { kind, readyState: 'live', stop: vi.fn() } as unknown as MediaStreamTrack
      tracks.push(track)
      stream.dispatchEvent(new Event('addtrack'))
      return track
    }
    return { stream, teacherVideo, add }
  }

  it.each([0, 150])('connects late Original tracks after play without blocking preparation (%i ms)', async (delay) => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeLateCapture()
    const mix = await prepareComparisonAudio(capture.teacherVideo, delay)
    expect(mix).not.toBeNull()
    expect(teacherSource.connect).not.toHaveBeenCalled()
    const ready = vi.fn()
    const waiting = mix!.waitForAudio!().then(ready)
    await Promise.resolve()
    expect(ready).not.toHaveBeenCalled()
    const videoTrack = capture.add('video')
    expect(videoTrack.stop).toHaveBeenCalledOnce()
    capture.add('audio')
    await waiting
    expect(teacherSource.connect).toHaveBeenCalledWith(mixedDestination)
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(capture.stream)
    // Duplicate notifications cannot double the music or rewire playback.
    capture.stream.dispatchEvent(new Event('addtrack'))
    expect(teacherSource.connect).toHaveBeenCalledOnce()
    const laterVideoTrack = capture.add('video')
    expect(laterVideoTrack.stop).toHaveBeenCalledOnce()
    mix!.cleanup()
  })

  it('rejects a permanently empty capture instead of claiming a silent bus is ready', async () => {
    vi.useFakeTimers()
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeLateCapture()
    const mix = await prepareComparisonAudio(capture.teacherVideo)
    const checked = expect(mix!.waitForAudio!()).rejects.toThrow('音轨未就绪')
    await vi.advanceTimersByTimeAsync(3000)
    await checked
    mix!.cleanup()
    expect(teacherSource.connect).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels readiness and removes late listeners on cleanup', async () => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeLateCapture()
    const remove = vi.spyOn(capture.stream, 'removeEventListener')
    const mix = await prepareComparisonAudio(capture.teacherVideo)
    const checked = expect(mix!.waitForAudio!()).rejects.toThrow('cancelled')
    mix!.cleanup()
    await checked
    capture.add('audio')
    expect(remove).toHaveBeenCalledWith('addtrack', expect.any(Function))
    expect(teacherSource.connect).not.toHaveBeenCalled()
    await expect(mix!.waitForAudio!()).rejects.toThrow('cancelled')
  })

  it('surfaces a late source failure instead of recording an empty mix', async () => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeLateCapture()
    context.createMediaStreamSource.mockImplementationOnce(() => { throw new Error('source rejected') })
    const mix = await prepareComparisonAudio(capture.teacherVideo)
    const checked = expect(mix!.waitForAudio!()).rejects.toThrow('source rejected')
    capture.add('audio')
    await checked
    mix!.cleanup()
  })

  it('does not hide zero-delay capture/source errors', async () => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    await expect(prepareComparisonAudio({ captureStream: () => { throw new Error('capture failed') } } as unknown as HTMLVideoElement))
      .rejects.toThrow('capture failed')
    const capture = makeTeacherCapture()
    context.createMediaStreamSource.mockImplementationOnce(() => { throw new Error('source failed') })
    await expect(prepareComparisonAudio(capture.teacherVideo)).rejects.toThrow('source failed')
    expect(capture.stopTeacherAudio).toHaveBeenCalledOnce()
  })

  it('does not treat an interrupted audio context as a working recorder', async () => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()
    context.state = 'interrupted'
    await expect(prepareComparisonAudio(capture.teacherVideo)).rejects.toThrow('音频未启动')
    expect(capture.stopTeacherAudio).toHaveBeenCalledOnce()
  })

  it('times out a browser-blocked audio resume without leaking capture tracks', async () => {
    vi.useFakeTimers()
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()
    context.state = 'suspended'
    context.resume.mockImplementationOnce(() => new Promise(() => {}))
    const checked = expect(prepareComparisonAudio(capture.teacherVideo)).rejects.toThrow('启动超时')
    await vi.advanceTimersByTimeAsync(3000)
    await checked
    expect(capture.stopTeacherAudio).toHaveBeenCalledOnce()
    expect(context.createMediaStreamSource).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('records active stems, voice and metronome through the same150ms delay without Original leakage', async () => {
    const { registerPracticeMusic, prepareComparisonAudio, playCountVoice, playMetronomeBeat } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()
    const music = { context, connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode
    const release = registerPracticeMusic(capture.teacherVideo, music, () => true)
    const mix = await prepareComparisonAudio(capture.teacherVideo, 150)
    await playCountVoice(4)
    await playMetronomeBeat(4)
    expect(capture.captureStream).not.toHaveBeenCalled()
    expect(music.connect).toHaveBeenCalledWith(output)
    expect(music.connect).toHaveBeenCalledWith(mixedDestination)
    expect(context.createMediaStreamSource).toHaveBeenCalledTimes(1)
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(mixedStream)
    expect(delayNode.delayTime.value).toBe(0.15)
    expect(delayNode.connect).not.toHaveBeenCalledWith(output)
    expect(mix?.track).toBe(recordingTrack)
    mix?.cleanup()
    expect(music.disconnect).not.toHaveBeenCalled()
    release()
    release()
    expect(music.disconnect).toHaveBeenCalledTimes(2)
  })

  it('keeps prepared but inactive stems out of the Original recording path', async () => {
    const { registerPracticeMusic, prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()
    const music = { context, connect: vi.fn(), disconnect: vi.fn() } as unknown as AudioNode
    const release = registerPracticeMusic(capture.teacherVideo, music, () => false)
    await prepareComparisonAudio(capture.teacherVideo)
    expect(capture.captureStream).toHaveBeenCalledOnce()
    release()
  })

  it('delays the whole recording bus while speakers remain live', async () => {
    const {
      playCountVoice,
      playMetronomeBeat,
      prepareComparisonAudio,
    } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()

    const mix = await prepareComparisonAudio(capture.teacherVideo, 250)
    await playCountVoice(3, 1.25)
    await playMetronomeBeat(1, 'wood', 1.5)

    expect(mix?.track).toBe(recordingTrack)
    expect(teacherSource.connect).toHaveBeenCalledWith(mixedDestination)
    expect(context.createMediaStreamSource).toHaveBeenCalledWith(mixedStream)
    expect(delayedBusSource.connect).toHaveBeenCalledWith(delayNode)
    expect(context.createDelay).toHaveBeenCalledWith(0.5)
    expect(delayNode.delayTime.value).toBe(0.25)
    expect(delayNode.connect).toHaveBeenCalledWith(recordingDestination)
    expect(countGain.connect).toHaveBeenCalledWith(mixedDestination)
    expect(countGain.connect).toHaveBeenCalledWith(output)
    expect(delayNode.connect).not.toHaveBeenCalledWith(output)

    mix?.cleanup()
    mix?.cleanup()
    expect(delayedBusSource.disconnect).toHaveBeenCalledTimes(1)
    expect(delayNode.disconnect).toHaveBeenCalledTimes(1)
    expect(teacherSource.disconnect).toHaveBeenCalledTimes(1)
    expect(recordingTrack.stop).toHaveBeenCalledTimes(1)
    expect(mixedTrack.stop).not.toHaveBeenCalled()
    expect(capture.stopTeacherAudio).toHaveBeenCalledTimes(1)
    expect(capture.stopTeacherVideo).toHaveBeenCalledTimes(1)
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 501])(
    'rejects an invalid recording delay of %s before capturing media',
    async (invalidDelay) => {
      const { prepareComparisonAudio } = await import(
        '../src/audio/countVoiceAudio'
      )
      const capture = makeTeacherCapture()

      await expect(
        prepareComparisonAudio(capture.teacherVideo, invalidDelay),
      ).rejects.toBeInstanceOf(RangeError)
      expect(capture.captureStream).not.toHaveBeenCalled()
      expect(context.createMediaStreamDestination).not.toHaveBeenCalled()
    },
  )

  it('throws instead of returning undelayed audio when Web Audio is unavailable', async () => {
    Object.defineProperty(window, 'AudioContext', {
      configurable: true,
      value: undefined,
    })
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()

    await expect(
      prepareComparisonAudio(capture.teacherVideo, 100),
    ).rejects.toThrow('Recording audio delay requires Web Audio')
    expect(capture.stopTeacherAudio).toHaveBeenCalledTimes(1)
    expect(capture.stopTeacherVideo).toHaveBeenCalledTimes(1)
  })

  it('fails closed when delayed recording cannot capture the teacher media', async () => {
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const captureStream = vi.fn(() => undefined)
    const teacherVideo = { captureStream } as unknown as HTMLVideoElement

    await expect(prepareComparisonAudio(teacherVideo, 100)).rejects.toThrow(
      '无法捕获原曲声音',
    )
    expect(captureStream).toHaveBeenCalledTimes(1)
    expect(context.createMediaStreamDestination).not.toHaveBeenCalled()
  })

  it('cleans every partial resource when delayed graph setup fails', async () => {
    const failure = new Error('destination rejected the delay node')
    const extraRecordingTrack = { stop: vi.fn() }
    context.createMediaStreamDestination.mockReset()
    context.createMediaStreamDestination
      .mockImplementationOnce(() => mixedDestination)
      .mockImplementation(() => ({
        stream: {
          getAudioTracks: () => [recordingTrack, extraRecordingTrack],
        },
      }))
    delayNode.connect.mockImplementationOnce(() => {
      throw failure
    })
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const capture = makeTeacherCapture()

    await expect(
      prepareComparisonAudio(capture.teacherVideo, 200),
    ).rejects.toBe(failure)
    expect(delayedBusSource.disconnect).toHaveBeenCalledTimes(1)
    expect(delayNode.disconnect).toHaveBeenCalledTimes(1)
    expect(teacherSource.disconnect).toHaveBeenCalledTimes(1)
    expect(recordingTrack.stop).toHaveBeenCalledTimes(1)
    expect(extraRecordingTrack.stop).toHaveBeenCalledTimes(1)
    expect(mixedTrack.stop).not.toHaveBeenCalled()
    expect(capture.stopTeacherAudio).toHaveBeenCalledTimes(1)
    expect(capture.stopTeacherVideo).toHaveBeenCalledTimes(1)
  })

  it('releases ten delayed recording graphs without stopping the shared bus', async () => {
    const outputTracks: Array<{ stop: ReturnType<typeof vi.fn> }> = []
    const teacherSources: Array<{
      connect: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }> = []
    const delayedSources: Array<{
      connect: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }> = []
    const delayNodes: Array<{
      delayTime: { value: number }
      connect: ReturnType<typeof vi.fn>
      disconnect: ReturnType<typeof vi.fn>
    }> = []
    context.createMediaStreamDestination.mockReset()
    context.createMediaStreamDestination
      .mockImplementationOnce(() => mixedDestination)
      .mockImplementation(() => {
        const track = { stop: vi.fn() }
        outputTracks.push(track)
        return { stream: { getAudioTracks: () => [track] } }
      })
    context.createMediaStreamSource.mockReset()
    context.createMediaStreamSource.mockImplementation((stream) => {
      const source = { connect: vi.fn(), disconnect: vi.fn() }
      if (stream === mixedStream) delayedSources.push(source)
      else teacherSources.push(source)
      return source
    })
    context.createDelay.mockReset()
    context.createDelay.mockImplementation(() => {
      const node = {
        delayTime: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }
      delayNodes.push(node)
      return node
    })
    const { prepareComparisonAudio } = await import('../src/audio/countVoiceAudio')
    const captures = Array.from({ length: 10 }, () => makeTeacherCapture())

    for (const capture of captures) {
      const mix = await prepareComparisonAudio(capture.teacherVideo, 125)
      mix?.cleanup()
      mix?.cleanup()
    }

    expect(context.createMediaStreamDestination).toHaveBeenCalledTimes(11)
    expect(outputTracks).toHaveLength(10)
    expect(teacherSources).toHaveLength(10)
    expect(delayedSources).toHaveLength(10)
    expect(delayNodes).toHaveLength(10)
    for (const track of outputTracks) expect(track.stop).toHaveBeenCalledTimes(1)
    for (const source of teacherSources) {
      expect(source.disconnect).toHaveBeenCalledTimes(1)
    }
    for (const source of delayedSources) {
      expect(source.disconnect).toHaveBeenCalledTimes(1)
    }
    for (const node of delayNodes) {
      expect(node.delayTime.value).toBe(0.125)
      expect(node.disconnect).toHaveBeenCalledTimes(1)
    }
    for (const capture of captures) {
      expect(capture.stopTeacherAudio).toHaveBeenCalledTimes(1)
      expect(capture.stopTeacherVideo).toHaveBeenCalledTimes(1)
    }
    expect(mixedTrack.stop).not.toHaveBeenCalled()
  })

  it('synthesizes an accented metronome sound into speakers and recording mix', async () => {
    const { playMetronomeBeat } = await import('../src/audio/countVoiceAudio')
    await playMetronomeBeat(1, 'wood', 1.5)

    expect(context.createOscillator).toHaveBeenCalled()
    expect(oscillator.type).toBe('triangle')
    expect(oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(900, 10)
    expect(oscillator.connect).toHaveBeenCalledWith(countGain)
    expect(countGain.connect).toHaveBeenCalledWith(output)
    expect(countGain.connect).toHaveBeenCalledWith(mixedDestination)
    expect(oscillator.start).toHaveBeenCalledWith(10)
    expect(oscillator.stop).toHaveBeenCalledWith(10.08)
  })

  it('keeps a double-time midpoint unaccented even after dance count 8', async () => {
    const { playMetronomeBeat } = await import('../src/audio/countVoiceAudio')
    await playMetronomeBeat(1, 'click', 1, false)

    expect(oscillator.frequency.setValueAtTime).toHaveBeenCalledWith(1200, 10)
  })
})
