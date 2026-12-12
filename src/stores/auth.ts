import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import dayjs from 'dayjs'
import type { Session } from '@/types'
import type { ApiResponse, ViewValidateUser } from '@/types/api'
import { i18n } from '@/i18n'
import { userValidate } from '@/services/api/user'
import {
  clearSession,
  loadSession,
  saveSession,
} from '@/services/repositories/session'
import { formatVietnamDateTime } from '@/utils/localDateTime'

function sessionFromUser(user: ViewValidateUser): Session | null {
  const userId = user.id?.trim()
  const code = user.code?.trim()
  if (!userId && !code) return null
  return {
    email: user.email?.trim() || code || userId || '',
    loggedInAt: Date.now(),
    userId: userId || undefined,
    code: code || undefined,
    name: user.name?.trim() || undefined,
    roleId: user.roleId,
    roleName: user.roleName ?? undefined,
    isAdmin: user.isAdmin === true,
    accessToken: user.accessToken ?? undefined,
    refreshToken: user.refreshToken ?? undefined,
  }
}

export const useAuthStore = defineStore('auth', () => {
  const session = ref<Session | null>(null)
  const loaded = ref(false)
  const unauthorized = ref(false)
  const countdown = ref(3)
  const isLoggedIn = computed(() => Boolean(session.value?.userId || session.value?.code))

  /** Mobile stocktake session needs offline catalog; web login does not. */
  const needsOfflineCatalog = computed(
    () => session.value?.factoryId != null && session.value?.cycleId != null,
  )

  const canEnterApp = computed(() => {
    if (!isLoggedIn.value) return false
    if (!needsOfflineCatalog.value) return true
    return session.value?.offlineCatalogReady === true
  })

  async function load() {
    const stored = await loadSession()
    if (
      stored &&
      stored.factoryId != null &&
      stored.cycleId != null &&
      stored.offlineCatalogReady !== true
    ) {
      await clearSession()
      session.value = null
    } else {
      session.value = stored
    }
    loaded.value = true
  }

  async function login(
    code: string,
    options: {
      password?: string
      platform: 'Mobile' | 'Website'
      requireAllowWeb?: boolean
    },
  ): Promise<ApiResponse<ViewValidateUser>> {
    const t = i18n.global.t
    const password = options.password?.trim()
    const res = await userValidate({
      code: code.trim(),
      platform: options.platform,
      loginAt: formatVietnamDateTime(),
      ...(password ? { password } : {}),
    })
    if (!res.success || !res.data) return res
    if (res.data.isActive === false) {
      return { ...res, success: false, message: t('auth.inactive') }
    }
    if (options.requireAllowWeb && res.data.allowWeb === false) {
      return { ...res, success: false, message: t('auth.webNotAllowed') }
    }
    const next = sessionFromUser(res.data)
    if (!next) return { ...res, success: false, message: t('auth.invalid') }
    await saveSession(next)
    session.value = next
    unauthorized.value = false
    countdown.value = 3
    return res
  }

  function beginUnauthorized() {
    if (unauthorized.value || !session.value) return
    unauthorized.value = true
    countdown.value = 3
  }

  function cycleToIso(cycle: Date | string): string {
    if (cycle instanceof Date) return dayjs(cycle).format('YYYY-MM-DD')
    const trimmed = cycle.trim()
    const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed)
    if (dmy) {
      const [, day, month, year] = dmy
      return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
    }
    const parsed = dayjs(trimmed)
    return parsed.isValid() ? parsed.format('YYYY-MM-DD') : trimmed
  }

  async function setLoginSelection(
    factory: string,
    cycle: Date | string,
    factoryName?: string,
    factoryId?: number,
    abbr?: string,
    cycleId?: number,
  ) {
    const code = factory.trim()
    const name = factoryName?.trim()
    const short = abbr?.trim()
    const next: Session = {
      ...(session.value ?? { email: '', loggedInAt: Date.now() }),
      factory: code,
      factoryName: name || code || undefined,
      factoryId,
      abbr: short || undefined,
      cycle: cycleToIso(cycle),
      cycleId,
      // Incomplete until offline download finishes all APIs.
      offlineCatalogReady: false,
    }
    await saveSession(next)
    session.value = next
  }

  async function markOfflineCatalogReady() {
    if (!session.value) return
    const next: Session = { ...session.value, offlineCatalogReady: true }
    await saveSession(next)
    session.value = next
  }

  async function expireSession() {
    await clearSession()
    session.value = null
    unauthorized.value = false
    countdown.value = 3
  }

  async function logout() {
    await expireSession()
  }

  return {
    session,
    loaded,
    unauthorized,
    countdown,
    isLoggedIn,
    needsOfflineCatalog,
    canEnterApp,
    load,
    login,
    setLoginSelection,
    markOfflineCatalogReady,
    logout,
    beginUnauthorized,
    expireSession,
  }
})
