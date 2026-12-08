import axios from 'axios'
import { trError } from '@/i18n'

function pickMessage(body: Record<string, unknown>): string {
  for (const key of ['message', 'detail', 'title']) {
    const value = body[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

/**
 * Same conditions that map to `errors.network` ("Server đang bảo trì...").
 * Includes SignalR negotiate/fetch failures (often not AxiosError).
 */
export function isNetworkFailure(error: unknown): boolean {
  if (axios.isAxiosError(error)) {
    return error.code === 'ERR_NETWORK' || error.code === 'ECONNABORTED'
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  const lower = message.toLowerCase()
  return (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('network request failed') ||
    lower.includes('failed to complete negotiation') ||
    lower.includes('failed to start the connection') ||
    lower.includes('err_connection') ||
    lower.includes('econnrefused') ||
    lower.includes('econnaborted') ||
    lower.includes('enotfound')
  )
}

export function readApiFailure(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const body = error.response?.data
    if (body && typeof body === 'object') {
      return pickMessage(body as Record<string, unknown>) || error.message
    }
    if (isNetworkFailure(error)) {
      return trError('network')
    }
    return error.message
  }
  if (isNetworkFailure(error)) {
    return trError('network')
  }
  if (error instanceof Error) return error.message
  return String(error)
}
