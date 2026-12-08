import { ref, readonly } from 'vue'
import * as signalR from '@microsoft/signalr'
import { App } from '@capacitor/app'
import { isNative } from '@/adapters/platform'
import { isNetworkFailure } from '@/services/api/error'
import { useAuthStore } from '@/stores/auth'
import { useNetworkStore } from '@/stores/network'
import { useSettingsStore } from '@/stores/settings'
import { resolveApiUrl } from '@/services/repositories/settings'

/** Hub path under API origin — override with VITE_SIGNALR_HUB_PATH if BE differs. */
const HUB_PATH = (import.meta.env.VITE_SIGNALR_HUB_PATH || '/hubs/position').replace(/\/$/, '')

export type PositionGroupDto = {
  factoryId: number
  warehouseId: number
  wPositionId: number
  cycleId: number
}

type HubHandler = (...args: unknown[]) => void

let connection: signalR.HubConnection | null = null
let startPromise: Promise<void> | null = null
let appStateHandle: { remove: () => Promise<void> } | null = null
let onlineBound = false

const pendingHandlers = new Map<string, Set<HubHandler>>()
const resyncHandlers = new Set<() => void>()

const isConnected = ref(false)
/** Group đã join thành công trên server (mất khi connection ngắt). */
const currentGroup = ref<PositionGroupDto | null>(null)

/** Group mà UI muốn (filter đang áp). Giữ lại xuyên suốt offline/reconnect. */
let desiredGroup: PositionGroupDto | null = null

/** true khi chủ động stop() → không auto start lại, bỏ qua lỗi cancel. */
let stopped = false
let syncChain: Promise<void> = Promise.resolve()
let resuming = false
/**
 * Server bảo trì / unreachable (errors.network).
 * Chỉ clear khi HTTP API thành công — không probe negotiate định kỳ.
 */
let serverUnreachable = false

const AUTO_RECONNECT_DELAYS_MS = [0, 2000, 5000, 10000, 30000] as const

/** Prefer Capacitor network store when available; fall back to navigator.onLine. */
function isDeviceOnline(): boolean {
  const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine
  if (!browserOnline) return false
  try {
    return useNetworkStore().online
  } catch {
    return browserOnline
  }
}

function sameGroup(a: PositionGroupDto | null, b: PositionGroupDto | null): boolean {
  if (a == null || b == null) return a === b
  return (
    a.factoryId === b.factoryId &&
    a.warehouseId === b.warehouseId &&
    a.wPositionId === b.wPositionId &&
    a.cycleId === b.cycleId
  )
}

function hubUrl(): string {
  const settings = useSettingsStore()
  const base = resolveApiUrl(settings.current.apiUrl).replace(/\/$/, '')
  const path = HUB_PATH.startsWith('/') ? HUB_PATH : `/${HUB_PATH}`
  return `${base}${path}`
}

function hubIsConnected(): boolean {
  return connection != null && connection.state === signalR.HubConnectionState.Connected
}

function attachPendingHandlers(conn: signalR.HubConnection): void {
  for (const [event, cbs] of pendingHandlers) {
    for (const cb of cbs) conn.on(event, cb)
  }
}

/** Đăng ký callback để refetch dữ liệu sau khi online lại (có thể đã lỡ event lúc offline). */
function onResync(cb: () => void): () => void {
  resyncHandlers.add(cb)
  return () => {
    resyncHandlers.delete(cb)
  }
}

/** Coalesce resumeSync + onreconnected both firing notifyResync on the same online event. */
let resyncNotifyTimer: ReturnType<typeof setTimeout> | null = null
const RESYNC_NOTIFY_DEBOUNCE_MS = 400

function notifyResync(): void {
  if (resyncNotifyTimer) clearTimeout(resyncNotifyTimer)
  resyncNotifyTimer = setTimeout(() => {
    resyncNotifyTimer = null
    for (const cb of resyncHandlers) {
      try {
        cb()
      } catch (e) {
        console.warn('[positionHub] resync handler error', e)
      }
    }
  }, RESYNC_NOTIFY_DEBOUNCE_MS)
}

/**
 * HTTP API failed with errors.network — pause all negotiate / auto-reconnect.
 * Called from axios interceptor (and negotiate failure path).
 */
export function notifyApiUnreachable(): void {
  if (serverUnreachable) return
  serverUnreachable = true
  console.info('[positionHub] server unreachable — pause negotiate')
  const conn = connection
  if (!conn) return
  const state = conn.state
  if (
    state === signalR.HubConnectionState.Connected ||
    state === signalR.HubConnectionState.Connecting ||
    state === signalR.HubConnectionState.Reconnecting
  ) {
    void conn.stop().catch(() => {
      // ignore
    })
  }
}

/**
 * HTTP API succeeded — server is back. Clear pause and resume hub if filter active.
 */
export function notifyApiReachable(): void {
  if (!serverUnreachable) return
  serverUnreachable = false
  console.info('[positionHub] server reachable — resume hub if needed')
  if (!stopped && desiredGroup && isDeviceOnline()) void resumeSync()
}

/**
 * Đưa trạng thái server về đúng desiredGroup.
 * Idempotent: gọi bao nhiêu lần cũng được.
 */
async function reconcile(): Promise<void> {
  if (stopped || !hubIsConnected()) return
  const conn = connection!

  const prev = currentGroup.value
  const next = desiredGroup

  if (prev && !sameGroup(prev, next)) {
    try {
      await conn.invoke('LeavePositionGroup', prev)
      console.info('[positionHub] LeavePositionGroup', prev)
    } catch (err) {
      if (!stopped) console.warn('[positionHub] LeavePositionGroup failed', err)
    }
    currentGroup.value = null
  }

  if (next && !sameGroup(currentGroup.value, next)) {
    await conn.invoke('JoinPositionGroup', next)
    currentGroup.value = { ...next }
    console.info('[positionHub] JoinPositionGroup', next)
  }
}

/** Xếp hàng tuần tự để Join/Leave không chạy chồng nhau. */
function enqueueReconcile(): Promise<void> {
  syncChain = syncChain
    .then(reconcile)
    .catch((err) => {
      // stop() / mất mạng giữa chừng là bình thường, lần reconnect sau sẽ reconcile lại
      if (!stopped) console.warn('[positionHub] reconcile failed', err)
    })
  return syncChain
}

async function ensureStarted(): Promise<boolean> {
  if (hubIsConnected()) {
    isConnected.value = true
    return true
  }
  if (serverUnreachable) return false
  if (!isDeviceOnline()) return false

  if (startPromise) {
    try {
      await startPromise
      return hubIsConnected()
    } catch {
      return false
    }
  }

  startPromise = (async () => {
    if (!connection) {
      connection = new signalR.HubConnectionBuilder()
        .withUrl(hubUrl(), {
          accessTokenFactory: () => useAuthStore().session?.accessToken?.trim() || '',
        })
        .withAutomaticReconnect({
          nextRetryDelayInMilliseconds: (ctx) => {
            if (serverUnreachable || !isDeviceOnline()) return null
            const delay = AUTO_RECONNECT_DELAYS_MS[ctx.previousRetryCount]
            return delay === undefined ? null : delay
          },
        })
        .configureLogging(signalR.LogLevel.Information)
        .build()

      attachPendingHandlers(connection)

      connection.onreconnecting(() => {
        isConnected.value = false
        // connectionId cũ mất → group trên server đã mất
        currentGroup.value = null
      })

      connection.onreconnected(() => {
        isConnected.value = true
        currentGroup.value = null
        void enqueueReconcile().then(notifyResync)
      })

      connection.onclose(() => {
        isConnected.value = false
        currentGroup.value = null
        // Chỉ resume khi không bảo trì — online thiết bị không đủ
        if (!stopped && desiredGroup && isDeviceOnline() && !serverUnreachable) {
          void resumeSync()
        }
      })
    }

    if (serverUnreachable || !isDeviceOnline()) return

    if (connection.state === signalR.HubConnectionState.Disconnected) {
      await connection.start()
      console.info('[positionHub] connected', hubUrl())
    }
    isConnected.value = hubIsConnected()
  })()

  try {
    await startPromise
    return hubIsConnected()
  } catch (err) {
    console.warn('[positionHub] start failed', err)
    isConnected.value = false
    if (isNetworkFailure(err)) {
      notifyApiUnreachable()
    }
    return false
  } finally {
    startPromise = null
  }
}

/**
 * One-shot reconnect when device online and server not marked bảo trì.
 * Does not loop/backoff — wait for notifyApiReachable after errors.network.
 */
async function resumeSync(): Promise<void> {
  if (resuming) return
  if (stopped || !desiredGroup) return
  if (!isDeviceOnline() || serverUnreachable) return

  resuming = true
  try {
    if (await ensureStarted()) {
      await enqueueReconcile()
      notifyResync()
    }
  } finally {
    resuming = false
  }
}

/**
 * Apply / Clear filter. Luôn lưu desiredGroup trước;
 * offline / bảo trì → không negotiate — chờ online + API OK rồi resumeSync.
 */
async function syncAppliedGroup(next: PositionGroupDto | null): Promise<void> {
  stopped = false
  desiredGroup = next ? { ...next } : null

  if (next && !hubIsConnected()) {
    if (!isDeviceOnline() || serverUnreachable) return
    const ok = await ensureStarted()
    if (!ok) return
  }
  await enqueueReconcile()
}

async function joinPositionGroup(dto: PositionGroupDto): Promise<void> {
  await syncAppliedGroup(dto)
}

async function leavePositionGroup(dto: PositionGroupDto): Promise<void> {
  if (sameGroup(desiredGroup, dto)) await syncAppliedGroup(null)
}

async function stop(): Promise<void> {
  stopped = true
  desiredGroup = null
  currentGroup.value = null
  serverUnreachable = false
  if (resyncNotifyTimer) {
    clearTimeout(resyncNotifyTimer)
    resyncNotifyTimer = null
  }
  const conn = connection
  connection = null
  isConnected.value = false
  try {
    // Server tự xóa khỏi group khi connection đóng — không cần Leave
    await conn?.stop()
  } catch {
    // ignore
  }
}

function on(event: string, cb: HubHandler): void {
  let set = pendingHandlers.get(event)
  if (!set) {
    set = new Set()
    pendingHandlers.set(event, set)
  }
  set.add(cb)
  connection?.on(event, cb)
}

function off(event: string, cb?: HubHandler): void {
  if (cb) {
    pendingHandlers.get(event)?.delete(cb)
    if (pendingHandlers.get(event)?.size === 0) pendingHandlers.delete(event)
    connection?.off(event, cb)
    return
  }
  pendingHandlers.delete(event)
  connection?.off(event)
}

function onBackOnline(): void {
  // Device online alone is not enough while server bảo trì
  if (!stopped && desiredGroup && isDeviceOnline() && !serverUnreachable) {
    void resumeSync()
  }
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') onBackOnline()
}

/** Resume app (native) + sự kiện mạng/tab hiển thị lại (web). */
function bindAppResume(): void {
  if (!onlineBound) {
    window.addEventListener('online', onBackOnline)
    document.addEventListener('visibilitychange', onVisibilityChange)
    onlineBound = true
  }

  if (!isNative() || appStateHandle) return
  void App.addListener('appStateChange', ({ isActive }) => {
    if (isActive) onBackOnline()
  }).then((handle) => {
    appStateHandle = handle
  })
}

async function unbindAppResume(): Promise<void> {
  if (onlineBound) {
    window.removeEventListener('online', onBackOnline)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    onlineBound = false
  }
  if (!appStateHandle) return
  try {
    await appStateHandle.remove()
  } catch {
    // ignore
  }
  appStateHandle = null
}

export function usePositionHub() {
  return {
    isConnected: readonly(isConnected),
    currentGroup: readonly(currentGroup),
    ensureStarted,
    stop,
    joinPositionGroup,
    leavePositionGroup,
    syncAppliedGroup,
    on,
    off,
    onResync,
    bindAppResume,
    unbindAppResume,
  }
}
