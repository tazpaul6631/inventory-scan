/**
 * Keep --app-height in sync with the visible viewport (iOS/Android URL bar).
 * Call once at app boot; safe to call multiple times (idempotent).
 */
let bound = false

function readViewportHeight(): number {
  const vv = window.visualViewport
  if (vv && vv.height > 0) return Math.round(vv.height)
  return Math.round(window.innerHeight || document.documentElement.clientHeight || 0)
}

function applyAppHeight(): void {
  const h = readViewportHeight()
  if (h <= 0) return
  document.documentElement.style.setProperty('--app-height', `${h}px`)
}

export function bindAppViewportHeight(): void {
  if (typeof window === 'undefined' || bound) return
  bound = true
  applyAppHeight()

  const onChange = () => applyAppHeight()
  window.addEventListener('resize', onChange)
  window.addEventListener('orientationchange', onChange)
  window.visualViewport?.addEventListener('resize', onChange)
  window.visualViewport?.addEventListener('scroll', onChange)
}
