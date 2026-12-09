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

/** Phone/tablet touch UI — keep mobile shell in landscape even when width ≥ 768. */
function isTouchPrimaryDevice(): boolean {
  if (typeof window === 'undefined') return false
  try {
    if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false
    if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) return true
    if (window.matchMedia('(pointer: coarse)').matches) return true
  } catch {
    // matchMedia unavailable
  }
  return navigator.maxTouchPoints > 0
}

function browserUserAgent(): string {
  if (typeof navigator === 'undefined') return ''
  return navigator.userAgent || ''
}

/** Phones stay on the mobile shell in landscape. Android tablets omit "Mobile". */
function isPhoneUserAgent(ua: string): boolean {
  return /iPhone|iPod|Windows Phone|webOS|BlackBerry|IEMobile|Opera Mini|Android.+Mobile/i.test(ua)
}

/** Desktop OS, including a narrow window or a touchscreen laptop. */
function isDesktopUserAgent(ua: string): boolean {
  if (/Android|iPhone|iPod|iPad/i.test(ua)) return false
  return /Windows NT|Macintosh|Linux|CrOS|X11/i.test(ua)
}

export function detectDeviceShell(): DeviceShell {
  const forced = forcedShell()
  if (forced === 'mobile') return 'mobile'
  if (forced === 'web') return 'web'

  const ua = browserUserAgent()
  if (ua && isPhoneUserAgent(ua)) return 'mobile'
  if (ua && isDesktopUserAgent(ua)) return 'web'

  const width = typeof window === 'undefined' ? 1280 : window.innerWidth
  // Unknown devices only: touch phones stay mobile when rotated (often width > 768).
  if (isTouchPrimaryDevice() && width < 1024) return 'mobile'
  if (width < 768) return 'mobile'
  if (width < 1024) return 'tablet'
  return 'web'
}

function isAppShell(): boolean {
  const forced = forcedShell()
  if (forced === 'mobile') return true
  if (forced === 'web') return false
  return isNative() || detectDeviceShell() === 'mobile'
}

export function homePathForShell(): string {
  return isAppShell() ? '/app/mobile/scan' : '/web/users'
}

export function pathMatchesShell(path: string): boolean {
  if (isAppShell()) return path.startsWith('/app/mobile')
  return path.startsWith('/web')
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
