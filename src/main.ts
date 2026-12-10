import { createApp } from 'vue'
import { createPinia } from 'pinia'
import PrimeVue from 'primevue/config'
import Aura from '@primeuix/themes/aura'
import ToastService from 'primevue/toastservice'
import ConfirmationService from 'primevue/confirmationservice'
import App from './App.vue'
import router from './router'
import { i18n } from '@/i18n'
import { applyNativeChrome, isNative } from '@/adapters/platform'
import { bindAppViewportHeight } from '@/composables/useAppViewportHeight'
import { installExternalWebLinkGuard } from '@/adapters/externalWeb'
import { preloadVoices, unlockWebAudioOnce } from '@/utils/speakImportantText'
import 'primeicons/primeicons.css'
import './styles/app.css'

function blockBrowserZoom(): void {
  if (isNative()) return

  document.addEventListener('gesturestart', (event) => {
    event.preventDefault()
  })

  let lastTouch = 0
  document.addEventListener(
    'touchend',
    (event) => {
      const now = Date.now()
      if (now - lastTouch <= 300) event.preventDefault()
      lastTouch = now
    },
    { passive: false },
  )
}

bindAppViewportHeight()
void applyNativeChrome()
void installExternalWebLinkGuard()
blockBrowserZoom()

const app = createApp(App)

app.use(createPinia())
app.use(i18n)
app.use(router)
app.use(PrimeVue, {
  ripple: false,
  theme: {
    preset: Aura,
    options: {
      darkModeSelector: '.app-dark',
    },
  },
})
app.use(ToastService)
app.use(ConfirmationService)
preloadVoices()
unlockWebAudioOnce()
app.mount('#app')
