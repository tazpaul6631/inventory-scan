import { createRouter, createWebHashHistory } from 'vue-router'
import AppLayout from '@/components/layout/AppLayout.vue'
import { useAuthStore } from '@/stores/auth'
import { homePathForShell, loginRouteName, pathMatchesShell } from '@/adapters/platform'

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/login/mobile',
      name: 'login-mobile',
      component: () => import('@/views/LoginView.vue'),
      meta: { public: true },
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { public: true },
    },
    {
      path: '/',
      component: AppLayout,
      children: [
        { path: '', redirect: { name: 'login' } },
        {
          path: 'web', redirect: () => {
            const auth = useAuthStore()
            return homePathForShell(auth.session?.cycleId, auth.session?.isAdmin === true)
          }
        },
        { path: 'web/users', name: 'web-users', component: () => import('@/views/web/UsersPage.vue') },
        {
          path: 'web/cycles',
          name: 'web-cycles',
          component: () => import('@/views/web/CyclesPage.vue'),
        },
        {
          path: 'web/factories',
          name: 'web-factories',
          component: () => import('@/views/web/FactoriesPage.vue'),
        },
        {
          path: 'web/warehouses',
          name: 'web-warehouses',
          component: () => import('@/views/web/WarehousesPage.vue'),
        },
        {
          path: 'web/positions',
          name: 'web-positions',
          component: () => import('@/views/web/PositionsPage.vue'),
        },
        {
          path: 'web/organizations',
          name: 'web-organizations',
          component: () => import('@/views/web/OrganizationsPage.vue'),
        },
        {
          path: 'web/asset-info',
          name: 'web-asset-info',
          component: () => import('@/views/web/AssetInfoPage.vue'),
        },
        {
          path: 'web/asset-scan-results',
          name: 'web-asset-scan-results',
          component: () => import('@/views/web/AssetInfoScanResultsPage.vue'),
        },
        {
          path: 'web/asset-scan-fail-log-view',
          name: 'web-asset-scan-fail-log-view',
          component: () => import('@/views/web/AssetInfoScanFailLogView.vue'),
        },
        {
          path: 'app/mobile',
          component: () => import('@/views/app/mobile/MobileShell.vue'),
          children: [
            { path: '', name: 'app-mobile', redirect: { name: 'mobile-scan' } },
            { path: 'scan', name: 'mobile-scan', component: () => import('@/views/app/mobile/ScanPage.vue') },
          ],
        },
      ],
    },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('@/views/PageNotFound.vue'), meta: { public: true } },
  ],
})

function isLoginRoute(name: unknown): boolean {
  return name === 'login' || name === 'login-mobile'
}

router.beforeEach((to) => {
  const auth = useAuthStore()
  const cycleId = auth.session?.cycleId
  if (!auth.loaded) {
    if (to.meta.public) return true
    return false
  }
  if (auth.unauthorized) {
    return !isLoginRoute(to.name)
  }
  if (to.meta.public) return true
  if (!auth.canEnterApp) {
    return { name: loginRouteName(to.path, cycleId), query: { redirect: to.fullPath } }
  }
  if (!pathMatchesShell(to.path, cycleId)) {
    return homePathForShell(cycleId, auth.session?.isAdmin === true)
  }
  if (to.name === 'web-cycles' && auth.session?.isAdmin !== true) {
    return homePathForShell(cycleId, false)
  }
  return true
})

export default router
