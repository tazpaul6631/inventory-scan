import axios from 'axios'
import { useSettingsStore } from '@/stores/settings'
import { useNetworkStore } from '@/stores/network'
import { useAuthStore } from '@/stores/auth'
import { resolveApiUrl } from '@/services/repositories/settings'
import { isNetworkFailure } from '@/services/api/error'
import { notifyApiReachable, notifyApiUnreachable } from '@/composables/usePositionHub'
import { trError } from '@/i18n'

/** Same fixed requestKey as security-app. Sent with requestBy after login. */
const REQUEST_BY_KEY = 'key_666ttp10tyuio72612aqzvntnmyt1r2y9y3tre78'

export const http = axios.create({
  timeout: 1500000,
})

http.interceptors.request.use((config) => {
  const settings = useSettingsStore()
  const network = useNetworkStore()
  const auth = useAuthStore()
  config.baseURL = resolveApiUrl(settings.current.apiUrl)
  if (!network.online) {
    return Promise.reject(new Error(trError('offlineHttp')))
  }
  const token = auth.session?.accessToken
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  // const requestBy = auth.session?.userId?.trim() ?? ''
  // if (requestBy) {
  //   config.headers.requestBy = requestBy
  //   config.headers.requestKey = REQUEST_BY_KEY
  // }
  return config
})

http.interceptors.response.use(
  (response) => {
    notifyApiReachable()
    return response
  },
  (error) => {
    if (isNetworkFailure(error)) {
      notifyApiUnreachable()
    }
    const status = axios.isAxiosError(error) ? error.response?.status : undefined
    const url = axios.isAxiosError(error) ? String(error.config?.url ?? '') : ''
    const isAuthCall = url.includes('/user/uc/validate') || url.includes('/user/uc/logout')
    if (status === 401 && !isAuthCall) {
      useAuthStore().beginUnauthorized()
    }
    return Promise.reject(error)
  },
)
