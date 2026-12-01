type SafariVideo = HTMLVideoElement & {
  webkitDisplayingFullscreen?: boolean
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
}

export function hasPlayerFullscreen(video?: HTMLVideoElement | null): boolean {
  return Boolean(document.fullscreenElement ||
    (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement ||
    (video as SafariVideo | null)?.webkitDisplayingFullscreen)
}

/** Fullscreen the visible display, never create or seek another media element. */
export function togglePlayerFullscreen(
  container: HTMLElement | null,
  fallbackVideo?: HTMLVideoElement | null,
): void {
  if (!container) return
  const safariVideo = fallbackVideo as SafariVideo | null
  const safariDocument = document as Document & {
    webkitFullscreenElement?: Element | null
    webkitExitFullscreen?: () => Promise<void> | void
  }
  if (document.fullscreenElement || safariDocument.webkitFullscreenElement) {
    const exit = document.exitFullscreen ?? safariDocument.webkitExitFullscreen
    try { void Promise.resolve(exit?.call(document)).catch(() => undefined) } catch { /* unavailable */ }
    return
  }
  if (safariVideo?.webkitDisplayingFullscreen) {
    try { safariVideo.webkitExitFullscreen?.() } catch { /* unavailable */ }
    return
  }
  const nativeFallback = () => {
    try { safariVideo?.webkitEnterFullscreen?.() } catch { /* browser declined */ }
  }
  const request = container.requestFullscreen ??
    (container as HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void })
      .webkitRequestFullscreen
  if (!request) { nativeFallback(); return }
  try { void Promise.resolve(request.call(container)).catch(nativeFallback) } catch { nativeFallback() }
}
