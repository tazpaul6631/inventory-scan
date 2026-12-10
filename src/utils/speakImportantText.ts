import { Capacitor } from '@capacitor/core'
import { TextToSpeech } from '@capacitor-community/text-to-speech'
import { SystemVolume } from '@/plugins/systemVolume.plugin'
import type { AppLocale } from '@/i18n'

const IMPORTANT_TTS_MIN_VOLUME = 0.9

export function ttsLangFromLocale(locale: AppLocale | string): string {
  if (locale === 'en') return 'en-US'
  if (locale === 'zh-TW') return 'zh-TW'
  return 'vi-VN'
}

let webAudioUnlocked = false
let cachedVoices: SpeechSynthesisVoice[] = []

function isIosWeb(): boolean {
  if (Capacitor.isNativePlatform()) return false
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/iPhone|iPad|iPod|CriOS|FxiOS|EdgiOS/i.test(ua)) return true
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1
}

/** Cache voices at startup. Native app keeps the TextToSpeech path. */
export function preloadVoices(): void {
  if (Capacitor.isNativePlatform()) return
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return

  const load = () => {
    cachedVoices = window.speechSynthesis.getVoices()
  }
  load()
  window.speechSynthesis.addEventListener('voiceschanged', load)
}

/** iOS web goes silent if a cached voice is set or cancel() runs before speak(). */
function speakOnIosWeb(text: string, lang: string): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    console.warn('[Important TTS] speechSynthesis không được hỗ trợ')
    return
  }

  const synth = window.speechSynthesis
  const utterance = new SpeechSynthesisUtterance(text)
  utterance.lang = lang
  utterance.rate = 1
  utterance.pitch = 1
  utterance.volume = 1

  let timer = 0
  const stop = () => {
    if (!timer) return
    window.clearInterval(timer)
    timer = 0
  }
  utterance.onend = stop
  utterance.onerror = stop

  synth.resume()
  synth.speak(utterance)

  timer = window.setInterval(() => {
    if (!synth.speaking && !synth.pending) {
      stop()
      return
    }
    if (synth.paused) synth.resume()
  }, 250)
}

/** First tap or key unlocks speechSynthesis for later reads that are not inside the click. */
export function unlockWebAudioOnce(): void {
  if (webAudioUnlocked || Capacitor.isNativePlatform()) return
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return

  const ios = isIosWeb()
  const events = ios
    ? (['touchend', 'click', 'keydown'] as const)
    : (['pointerdown', 'keydown'] as const)

  const unlock = () => {
    if (webAudioUnlocked) return
    webAudioUnlocked = true
    const utterance = new SpeechSynthesisUtterance(' ')
    if (ios) {
      utterance.volume = 0.01
      utterance.rate = 2
      window.speechSynthesis.resume()
    } else {
      utterance.volume = 0
    }
    window.speechSynthesis.speak(utterance)
    for (const eventName of events) window.removeEventListener(eventName, unlock)
  }

  for (const eventName of events) window.addEventListener(eventName, unlock)
}

async function getVoiceFor(lang: string): Promise<SpeechSynthesisVoice | null> {
  const synth = window.speechSynthesis
  let voices = cachedVoices.length ? cachedVoices : synth.getVoices()

  if (!voices.length) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000)
      synth.addEventListener(
        'voiceschanged',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
    })
    voices = synth.getVoices()
    if (voices.length) cachedVoices = voices
  }

  const prefix = lang.split('-')[0]
  return (
    voices.find((voice) => voice.lang === lang) ??
    voices.find((voice) => voice.lang.startsWith(prefix)) ??
    null
  )
}

async function speakOnWeb(text: string, lang: string): Promise<void> {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    console.warn('[Important TTS] speechSynthesis không được hỗ trợ')
    return
  }

  const synth = window.speechSynthesis
  synth.cancel()

  const voice = await getVoiceFor(lang)

  await new Promise<void>((resolve) => {
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = lang
    if (voice) utterance.voice = voice
    utterance.rate = 1
    utterance.pitch = 1
    utterance.volume = 1

    utterance.onend = () => resolve()
    utterance.onerror = () => resolve()

    synth.speak(utterance)
  })
}

/** TTS quan trọng: web dùng speechSynthesis; app thật tăng volume tạm rồi restore. */
export async function speakImportantText(text: string, lang = 'vi-VN'): Promise<void> {
  const value = text.trim()
  if (!value) return

  if (!Capacitor.isNativePlatform()) {
    if (isIosWeb()) {
      speakOnIosWeb(value, lang)
      return
    }
    await speakOnWeb(value, lang)
    return
  }

  let originalVolume: number | null = null
  let forcedVolume: number | null = null
  let maxVolume: number | null = null

  try {
    const volumeState = await SystemVolume.getMediaVolume()

    originalVolume = volumeState.current
    maxVolume = volumeState.max

    if (volumeState.percent < IMPORTANT_TTS_MIN_VOLUME) {
      const result = await SystemVolume.setMediaVolume({
        percent: IMPORTANT_TTS_MIN_VOLUME,
      })

      forcedVolume = result.current
    }

    await TextToSpeech.stop()
    await TextToSpeech.speak({
      text: value,
      lang,
      rate: 1,
      pitch: 1,
      volume: 1,
    })
  } catch (error) {
    console.warn('[Important TTS] Failed:', error)
  } finally {
    if (originalVolume === null || forcedVolume === null || maxVolume === null) {
      return
    }

    try {
      const currentVolume = await SystemVolume.getMediaVolume()

      // Chỉ restore nếu người dùng không tự chỉnh volume trong lúc TTS đang đọc.
      if (currentVolume.current === forcedVolume) {
        await SystemVolume.setMediaVolume({
          percent: originalVolume / maxVolume,
        })
      }
    } catch (error) {
      console.warn('[Important TTS] Restore volume failed:', error)
    }
  }
}
