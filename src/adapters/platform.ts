import { Capacitor } from '@capacitor/core'

export function isNative(): boolean {
  return Capacitor.isNativePlatform()
}

export async function applyNativeChrome(): Promise<void> {
  if (!isNative()) return
  document.documentElement.classList.add('is-native')
  try {
    const { StatusBar, Style } = await import('@capacitor/status-bar')
    await StatusBar.setOverlaysWebView({ overlay: true })
    await StatusBar.setBackgroundColor({ color: '#00000000' })
    await StatusBar.setStyle({ style: Style.Dark })
  } catch {
    // WebView / emulator may not support overlay.
  }
}



export function hasWebNfc(): boolean {
  return typeof window !== 'undefined' && Boolean(window.NDEFReader)
}


export type DeviceShell = 'web' | 'tablet' | 'mobile'

/** Build-time shell override: `web` | `mobile` (from VITE_APP_SHELL). */
function forcedShell(): 'web' | 'mobile' | null {
  const value = String(import.meta.env.VITE_APP_SHELL ?? '')
    .trim()
    .toLowerCase()
  if (value === 'web' || value === 'mobile') return value
  return null
}

function browserUserAgent(): string {
  if (typeof navigator === 'undefined') return ''
  return navigator.userAgent || ''
}

/** Desktop OS, including a narrow window or a touchscreen laptop. Phones keep width-based layout. */
function isDesktopUserAgent(ua: string): boolean {
  if (/Android|iPhone|iPod|iPad/i.test(ua)) return false
  return /Windows NT|Macintosh|Linux|CrOS|X11/i.test(ua)
}

export function detectDeviceShell(): DeviceShell {
  const forced = forcedShell()
  if (forced === 'mobile') return 'mobile'
  if (forced === 'web') return 'web'

  const ua = browserUserAgent()
  if (ua && isDesktopUserAgent(ua)) return 'web'

  const width = typeof window === 'undefined' ? 1280 : window.innerWidth
  // Phones and unknown devices follow width only.
  if (width < 768) return 'mobile'
  if (width < 1024) return 'tablet'
  return 'web'
}

/** Installed app (native or `VITE_APP_SHELL=mobile`). The public site is not this. */
export function isInstalledApp(): boolean {
  const forced = forcedShell()
  if (forced === 'mobile') return true
  if (forced === 'web') return false
  return isNative()
}

/** Mobile stocktake session, or the installed app. The public site follows `cycleId`, not window width. */
export function isMobileSession(cycleId?: number | null): boolean {
  return isInstalledApp() || cycleId != null
}

export function homePathForShell(cycleId?: number | null, isAdmin?: boolean): string {
  if (isMobileSession(cycleId)) return '/app/mobile/scan'
  return isAdmin ? '/web/users' : '/web/factories'
}

export function pathMatchesShell(path: string, cycleId?: number | null): boolean {
  if (isMobileSession(cycleId)) return path.startsWith('/app/mobile')
  return path.startsWith('/web')
}

/** Login route for a path. Mobile scan and the mobile link use `login-mobile`. */
export function loginRouteName(path: string, cycleId?: number | null): 'login' | 'login-mobile' {
  if (isInstalledApp() || cycleId != null) return 'login-mobile'
  if (path.startsWith('/app/mobile') || path.startsWith('/login/mobile')) return 'login-mobile'
  return 'login'
}

/** Production website origin that must open outside the native WebView. */
export function publicWebOrigin(): string {
  return String(import.meta.env.VITE_PUBLIC_WEB_ORIGIN ?? '')
    .trim()
    .replace(/\/+$/, '')
}

export function isPublicWebUrl(url: string): boolean {
  const origin = publicWebOrigin()
  if (!origin) return false
  try {
    const target = new URL(url, typeof window !== 'undefined' ? window.location.href : origin)
    const allowed = new URL(origin)
    return target.origin === allowed.origin
  } catch {
    return false
  }
}
