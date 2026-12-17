<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import dayjs from 'dayjs'
import Button from '@/components/ui/AppButton.vue'
import LocaleSelect from '@/components/layout/LocaleSelect.vue'
import UserMenu from '@/components/layout/UserMenu.vue'
import AppFooter from '@/components/layout/AppFooter.vue'
import { useAuthStore } from '@/stores/auth'
import {
  detectDeviceShell,
  homePathForShell,
  isInstalledApp,
  pathMatchesShell,
  type DeviceShell,
} from '@/adapters/platform'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const { session } = storeToRefs(auth)
const open = ref(false)
const collapsed = ref(false)
// const hoverOpen = ref(false)
const shell = ref<DeviceShell>(detectDeviceShell())
const appShell = computed(
  () => isInstalledApp() || route.path.startsWith('/app/mobile'),
)
const phoneWeb = computed(() => !appShell.value && shell.value === 'mobile')
const isDrawer = computed(() => shell.value !== 'web' || isInstalledApp())
const webIconRail = computed(() => !isDrawer.value && collapsed.value)
const showBackdrop = computed(() => isDrawer.value && open.value)
const localeSelect = ref<{ hide?: () => void }>()
// let hoverCloseTimer: ReturnType<typeof setTimeout> | null = null

// function dismissChromePopups() {
//   localeSelect.value?.hide?.()
// }

function refreshShell() {
  shell.value = detectDeviceShell()
}

// function clearHoverTimer() {
//   if (!hoverCloseTimer) return
//   clearTimeout(hoverCloseTimer)
//   hoverCloseTimer = null
// }

// function canHoverExpand() {
//   return webIconRail.value && window.matchMedia('(hover: hover) and (pointer: fine)').matches
// }

function closeSidebar() {
  open.value = false
  // hoverOpen.value = false
  // clearHoverTimer()
}

function toggleSidebar() {
  if (isDrawer.value) {
    open.value = !open.value
    return
  }
  // hoverOpen.value = false
  collapsed.value = !collapsed.value
}

// function onSidebarEnter() {
//   if (!canHoverExpand()) return
//   clearHoverTimer()
//   dismissChromePopups()
//   hoverOpen.value = true
// }

// function onSidebarLeave() {
//   if (!canHoverExpand()) return
//   clearHoverTimer()
//   hoverCloseTimer = setTimeout(() => {
//     hoverOpen.value = false
//   }, 160)
// }

function onBackdrop() {
  closeSidebar()
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeSidebar()
}

onMounted(() => {
  refreshShell()
  window.addEventListener('resize', refreshShell)
  window.addEventListener('keydown', onKeydown)
})

onUnmounted(() => {
  window.removeEventListener('resize', refreshShell)
  window.removeEventListener('keydown', onKeydown)
  // clearHoverTimer()
})

watch(isDrawer, (drawer) => {
  if (drawer) closeSidebar()
})

watch(() => route.fullPath, () => {
  closeSidebar()
})

watch(appShell, () => {
  if (!auth.isLoggedIn) return
  if (!pathMatchesShell(route.path, session.value?.cycleId)) {
    void router.replace(homePathForShell(session.value?.cycleId, session.value?.isAdmin === true))
  }
})

// Mobile shell has no sidebar: its only page is the scan page (title is set below).
const isAdmin = computed(() => session.value?.isAdmin === true)

const navGroups = computed(() => {
  if (appShell.value) return []
  return [
    {
      key: 'web',
      label: t('nav.web'),
      items: [
        ...(isAdmin.value
          ? [
            { to: '/web/users', icon: 'pi pi-users', label: t('nav.users') },
            { to: '/web/cycles', icon: 'pi pi-calendar', label: t('nav.cycles') }
          ]
          : []),
        { to: '/web/factories', icon: 'pi pi-building', label: t('nav.factories') },
        { to: '/web/warehouses', icon: 'pi pi-box', label: t('nav.warehouses') },
        { to: '/web/positions', icon: 'pi pi-map-marker', label: t('nav.positions') },
        { to: '/web/asset-info', icon: 'pi pi-database', label: t('nav.assetInfo') },
        { to: '/web/organizations', icon: 'pi pi-sitemap', label: t('nav.organizations') },
        { to: '/web/asset-scan-results', icon: 'pi pi-check-square', label: t('nav.assetScanResults') },
        { to: '/web/asset-scan-fail-log-view', icon: 'pi pi-exclamation-circle', label: t('nav.assetScanFailLog') },
      ],
    },
  ]
})

const homeTo = computed(
  () => navGroups.value.flatMap((group) => group.items)[0]?.to ?? '/web/factories',
)

const title = computed(() => {
  if (appShell.value) return t('nav.mobileScan')
  return (
    navGroups.value.flatMap((group) => group.items).find((link) => link.to === route.path)?.label || t('app.name')
  )
})

const factoryLabel = computed(
  () => session.value?.abbr?.trim() || session.value?.factory?.trim() || '',
)

const cycleLabel = computed(() => {
  const cycle = session.value?.cycle?.trim()
  if (!cycle) return ''
  const parsed = dayjs(cycle)
  return parsed.isValid() ? parsed.format('DD/MM/YYYY') : cycle
})

const sessionContextLabel = computed(() => {
  const parts = [factoryLabel.value, cycleLabel.value].filter(Boolean)
  return parts.join(' - ')
})

const hasMobileSessionContext = computed(
  () => Boolean(factoryLabel.value) && Boolean(cycleLabel.value),
)

let enforcingMobileSession = false

async function enforceMobileSessionContext() {
  if (enforcingMobileSession) return
  if (!appShell.value) return
  if (!auth.isLoggedIn) return
  if (!isInstalledApp() && session.value?.cycleId == null) return
  if (route.name === 'login' || route.name === 'login-mobile') return
  if (hasMobileSessionContext.value) return

  enforcingMobileSession = true
  try {
    await auth.logout()
    await router.replace({ name: 'login-mobile' })
  } finally {
    enforcingMobileSession = false
  }
}

watch(
  [appShell, () => auth.isLoggedIn, hasMobileSessionContext, () => route.name],
  () => {
    void enforceMobileSessionContext()
  },
  { immediate: true },
)
</script>

<template>
  <div class="shell-wrap">
    <div v-if="!appShell" class="sidebar-backdrop" :class="{ show: showBackdrop }" :aria-hidden="!showBackdrop"
      @click="onBackdrop" />
    <div class="shell" :class="{ drawer: isDrawer, collapsed: webIconRail }">
      <div class="shell-body">
        <div v-if="webIconRail" class="sidebar-rail-spacer" aria-hidden="true" />
        <aside v-if="!appShell" class="sidebar" :class="{ open }" @click.stop>
          <RouterLink :to="homeTo" class="brand brand-btn" :title="t('app.name')" @click="closeSidebar">
            <img class="brand-mark" src="/logo-icon.jpg" :alt="t('app.name')" />
            <div>
              <h1>{{ t('app.name') }}</h1>
            </div>
          </RouterLink>
          <nav class="sidebar-nav">
            <div v-for="group in navGroups" :key="group.key" class="sidebar-nav-group">
              <div class="sidebar-nav-label">{{ group.label }}</div>
              <RouterLink v-for="link in group.items" :key="link.to" :to="link.to" class="nav-link" :title="link.label"
                @click="closeSidebar">
                <i :class="link.icon" />
                <span>{{ link.label }}</span>
              </RouterLink>
            </div>
          </nav>
          <!-- <div v-if="!open && !webIconRail" class="sidebar-brand-foot">
            <img class="sidebar-brand-foot-logo" src="/logo-company.png" :alt="t('app.name')" />
            <p class="sidebar-brand-foot-copy">{{ t('footer.copyright') }}</p>
          </div> -->
        </aside>
        <div class="main">
          <header class="topbar">
            <div class="flex min-w-0 shrink items-center gap-2 text-cyan-700">
              <Button v-if="!appShell" class="menu-btn" icon="pi pi-bars" :aria-label="t('nav.menu')"
                @click="toggleSidebar" />
              <strong class="min-w-0 text-xl"
                :class="shell === 'mobile' ? 'whitespace-normal leading-tight' : 'truncate'">{{ title }}</strong>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <span v-if="appShell && hasMobileSessionContext"
                class="min-w-0 truncate rounded-xl border border-line bg-background px-2 py-1 text-sm font-bold text-ink"
                :title="sessionContextLabel">
                {{ sessionContextLabel }}
              </span>
              <LocaleSelect v-if="!appShell && !phoneWeb" ref="localeSelect" :compact="false" />
              <UserMenu ref="userMenu" :compact="appShell" :phone-web="phoneWeb" />
            </div>
          </header>
          <section class="content">
            <RouterView />
          </section>
          <AppFooter />
        </div>
      </div>
    </div>
  </div>
</template>
