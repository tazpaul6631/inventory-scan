<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useToast } from 'primevue/usetoast'
import DataTable from 'primevue/datatable'
import type { DataTableRowSelectEvent } from 'primevue/datatable'
import Button from 'primevue/button'
import Column from 'primevue/column'
import Checkbox from 'primevue/checkbox'
import Drawer from 'primevue/drawer'
import InputIcon from 'primevue/inputicon'
import IconField from 'primevue/iconfield'
import dayjs from 'dayjs'
import Dialog from '@/components/ui/AppDialog.vue'
import Select from '@/components/ui/AppSelect.vue'
import FloatLabel from '@/components/ui/AppFloatLabel.vue'
import DatePicker from '@/components/ui/AppDatePicker.vue'
import InputText from '@/components/ui/AppInputText.vue'
import { skeletonRows } from '@/composables/useTableSkeleton'
import { useTablePaginator } from '@/composables/useTablePaginator'
import { exportAssetInfoScanFailLogExcel, queryAssetInfoScanFailLog } from '@/services/api/asset'
import {
  getAreaList,
  getCycleBaseList,
  getOrganizationList,
} from '@/services/api/category'
import { readApiFailure } from '@/services/api/error'
import { getUserBaseList } from '@/services/api/user'
import { resolveApiUrl } from '@/services/repositories/settings'
import { useSettingsStore } from '@/stores/settings'
import type { AssetInfoScanFailLogQueryRequest, ViewAssetInfoScanFailLog } from '@/types/api'

const { t } = useI18n()

/** Split scan time into date (line 1) and time (line 2). Invalid values keep the raw text on line 1. */
function scanAtParts(value?: string | null): { date: string; time: string } {
  if (!value) return { date: '', time: '' }
  const parsed = dayjs(value)
  if (!parsed.isValid()) return { date: value, time: '' }
  return { date: parsed.format('DD/MM/YYYY'), time: parsed.format('HH:mm:ss') }
}

/** Local wall-clock datetime sent to the API (no UTC conversion). */
const API_LOCAL_DATETIME = 'YYYY-MM-DDTHH:mm:ss'

const toast = useToast()
const settings = useSettingsStore()
const loading = ref(false)
const exporting = ref(false)
const rows = ref<ViewAssetInfoScanFailLog[]>([])
const selectedCustomer = ref<ViewAssetInfoScanFailLog | null>(null)
const imageDialogVisible = ref(false)
const total = ref(0)
const page = ref(0)
const pageSize = ref(50)
const { pageLinks, paginatorTemplate, pageReportTemplate } = useTablePaginator()

const cycleId = ref<number | null>(null)
const factoryId = ref<number | null>(null)
const warehouseId = ref<number | null>(null)
const orderCode = ref<string | null>(null)
const wPosition = ref<number | null>(null)
const scanWPosition = ref<number | null>(null)
const dates = ref<Date[] | null>(null)
const scanBy = ref<string | null>(null)
const method = ref<string | null>(null)
const methodOptions = computed(() => [
  { label: t('assetScanFailLog.methodScan'), value: 'Scan' },
  { label: t('assetScanFailLog.methodKeyInput'), value: 'KeyInput' },
])
const scanResult = ref<string | null>(null)
const vatNo = ref('')
const responsibleUnit = ref('')
const isMatteLabel = ref(false)
/** Ticked (default): send isComplete = true. Unticked: isComplete is not sent. */
// const isCompleteOnly = ref(true)
const filterDrawerVisible = ref(false)

const cycleOptions = ref<{ label: string; value: number }[]>([])
const warehouseOptions = ref<{ label: string; value: number }[]>([])
const orderCodeOptions = ref<{ label: string; value: string }[]>([])
const wPositionOptions = ref<{ label: string; value: number }[]>([])
const scanWPositionOptions = ref<{ label: string; value: number }[]>([])
const loadingCycles = ref(false)
const loadingOrderCodes = ref(false)
const loadingScanWPosition = ref(false)
const scanByOptions = ref<{ label: string; value: string }[]>([])
const loadingScanBy = ref(false)

let cyclesLoaded = false
let orderCodesLoadedFor: string | null = null
/** `factoryId|warehouseId` key the current position options were loaded for; null = not loaded. */
let wPositionsLoadedFor: string | null = null
/** Same key as `wPositionsLoadedFor`, for the scanned-position options. */
let scanWPositionsLoadedFor: string | null = null
let scanByLoaded = false
let loadRequestId = 0

/**
 * Drawer fields are drafts until Search. Applied copies are what paging and export send.
 */
let appliedVatNo = ''
let appliedResponsibleUnit = ''

/** Filters actually sent to the API, so paging and export always match the table. */
type AppliedFilters = Omit<AssetInfoScanFailLogQueryRequest, 'cycleId' | 'page' | 'pageSize'>
let appliedFilters: AppliedFilters = buildAppliedFilters()

function warnToast(summary: string) {
  toast.add({ severity: 'warn', summary, life: 2500, closable: false })
}

function factoryKey() {
  return factoryId.value == null ? '' : String(factoryId.value)
}

function factoryParams() {
  return factoryId.value == null ? {} : { factoryId: factoryId.value }
}

async function loadCycleOptions() {
  if (cyclesLoaded || loadingCycles.value) return
  loadingCycles.value = true
  try {
    const res = await getCycleBaseList()
    if (res.success === false) {
      warnToast(res.message || t('assetScanFailLog.loadCyclesError'))
      return
    }
    cycleOptions.value = (res.data ?? []).map((item) => ({
      label: item.name?.trim() || item.code?.trim() || String(item.id),
      value: item.id,
    }))
    cyclesLoaded = true
  } catch (err) {
    warnToast(readApiFailure(err) || t('assetScanFailLog.loadCyclesError'))
  } finally {
    loadingCycles.value = false
  }
}

async function loadOrderCodeOptions() {
  const key = factoryKey()
  if (orderCodesLoadedFor === key || loadingOrderCodes.value) return
  loadingOrderCodes.value = true
  try {
    const res = await getOrganizationList(factoryParams())
    if (key !== factoryKey()) return
    if (res.success === false) {
      warnToast(res.message || t('assetScanFailLog.loadOrderCodesError'))
      return
    }
    const names = new Set<string>()
    for (const item of res.data ?? []) {
      const name = item.name?.trim()
      if (name) names.add(name)
    }
    orderCodeOptions.value = [...names].map((name) => ({ label: name, value: name }))
    orderCodesLoadedFor = key
  } catch (err) {
    warnToast(readApiFailure(err) || t('assetScanFailLog.loadOrderCodesError'))
  } finally {
    loadingOrderCodes.value = false
  }
}

function wPositionKey() {
  return `${factoryId.value ?? ''}|${warehouseId.value ?? ''}`
}

async function loadScanWPositionOptions() {
  const key = wPositionKey()
  if (scanWPositionsLoadedFor === key || loadingScanWPosition.value) return
  loadingScanWPosition.value = true
  try {
    const res = await getAreaList({
      ...(warehouseId.value != null ? { warehouseId: warehouseId.value } : {}),
    })
    if (key !== wPositionKey()) return
    if (res.success === false) {
      warnToast(res.message || t('assetScanFailLog.loadPositionsError'))
      return
    }
    scanWPositionOptions.value = (res.data ?? []).map((item) => ({
      label: item.wposition?.trim() || String(item.id),
      value: item.id,
    }))
    scanWPositionsLoadedFor = key
  } catch (err) {
    warnToast(readApiFailure(err) || t('assetScanFailLog.loadPositionsError'))
  } finally {
    loadingScanWPosition.value = false
  }
}

async function loadScanByOptions() {
  if (scanByLoaded || loadingScanBy.value) return
  loadingScanBy.value = true
  try {
    const res = await getUserBaseList()
    if (res.success === false) {
      warnToast(res.message || t('assetScanFailLog.loadUsersError'))
      return
    }
    scanByOptions.value = (res.data ?? []).map((item) => {
      // const code = item.code?.trim()
      const name = item.name?.trim()
      return {
        // label: [code, name].filter(Boolean).join(' - ') || String(item.id),
        label: name || String(item.id),
        value: item.id,
      }
    })
    scanByLoaded = true
  } catch (err) {
    warnToast(readApiFailure(err) || t('assetScanFailLog.loadUsersError'))
  } finally {
    loadingScanBy.value = false
  }
}

function resetWPositionFilter() {
  wPosition.value = null
  wPositionOptions.value = []
  wPositionsLoadedFor = null
}

function resetScanWPositionFilter() {
  scanWPosition.value = null
  scanWPositionOptions.value = []
  scanWPositionsLoadedFor = null
}

function clearRows() {
  rows.value = []
  total.value = 0
}

/** scanAtFrom / scanAtTo only when both ends of the range are picked. */
function scanRangeParams(): { createdAtFrom?: string; createdAtTo?: string } {
  const [from, to] = dates.value ?? []
  if (!from || !to) return {}
  return {
    createdAtFrom: dayjs(from).startOf('day').format(API_LOCAL_DATETIME),
    createdAtTo: dayjs(to).endOf('day').format(API_LOCAL_DATETIME),
  }
}

/** Current drawer drafts, as API filters. Sent when the drawer closes with changes, on reset, or on a cycle change. */
function buildAppliedFilters(): AppliedFilters {
  return {
    ...(scanWPosition.value != null ? { scanWPositionId: scanWPosition.value } : {}),
    ...(orderCode.value ? { scanOrg: orderCode.value } : {}),
    ...(scanBy.value ? { createdBy: scanBy.value } : {}),
    ...(method.value ? { method: method.value } : {}),
    ...(appliedVatNo ? { vatNo: appliedVatNo } : {}),
    ...(isMatteLabel.value ? { isMatteLabel: true } : {}),
    ...scanRangeParams(),
  }
}

function commitFilters() {
  // Any committed change also picks up the text currently typed in the drawer.
  appliedVatNo = vatNo.value.trim()
  appliedResponsibleUnit = responsibleUnit.value.trim()
  appliedFilters = buildAppliedFilters()
}

/** Payload the open drawer would send, without writing it into the applied filters. */
function draftFilters(): AppliedFilters {
  const savedVatNo = appliedVatNo
  const savedResponsibleUnit = appliedResponsibleUnit
  appliedVatNo = vatNo.value.trim()
  appliedResponsibleUnit = responsibleUnit.value.trim()
  try {
    return buildAppliedFilters()
  } finally {
    appliedVatNo = savedVatNo
    appliedResponsibleUnit = savedResponsibleUnit
  }
}

function onDrawerHide() {
  if (JSON.stringify(draftFilters()) === JSON.stringify(appliedFilters)) return
  commitFilters()
  reloadFromFirstPage()
}

/** Range is applied once both ends are picked, or when the range is cleared. */
function onScanDatesChange(value: Date[] | null) {
  const [from, to] = value ?? []
  if (from && !to) return
  if (JSON.stringify(draftFilters()) === JSON.stringify(appliedFilters)) return
  commitFilters()
  reloadFromFirstPage()
}

/** Filters applied to the table. Omits paging so export covers the full result. */
function scanResultFilterParams(selectedCycleId: number): AssetInfoScanFailLogQueryRequest {
  return { cycleId: selectedCycleId, ...appliedFilters }
}

function exportDownloadName(filePath: string, fileName?: string | null): string {
  const named = fileName?.trim()
  if (named) return named
  const segment = filePath.split(/[\\/]/).pop()?.split('?')[0]?.trim()
  return segment || 'scan-results.xlsx'
}

/** Absolute filePath is used as-is. A relative path is joined to the API base. */
function exportFileUrl(filePath: string): string {
  if (/^https?:\/\//i.test(filePath)) return filePath
  const base = resolveApiUrl(settings.current.apiUrl).replace(/\/$/, '')
  const path = filePath.startsWith('/') ? filePath : `/${filePath}`
  return `${base}${path}`
}

function downloadExportFile(filePath: string, fileName?: string | null) {
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.src = exportFileUrl(filePath)
  frame.title = exportDownloadName(filePath, fileName)
  document.body.appendChild(frame)
  window.setTimeout(() => frame.remove(), 60_000)
}

async function onExportExcel() {
  const selectedCycleId = cycleId.value
  if (selectedCycleId == null || exporting.value) return
  exporting.value = true
  try {
    const res = await exportAssetInfoScanFailLogExcel(scanResultFilterParams(selectedCycleId))
    const filePath = res.data?.filePath?.trim()
    if (res.success === false || !filePath) {
      warnToast(res.message || t('assetScanFailLog.exportError'))
      return
    }
    await downloadExportFile(filePath, res.data?.fileName)
  } catch (err) {
    warnToast(readApiFailure(err) || t('assetScanFailLog.exportError'))
  } finally {
    exporting.value = false
  }
}

async function load() {
  const selectedCycleId = cycleId.value
  if (selectedCycleId == null) {
    loadRequestId += 1
    loading.value = false
    clearRows()
    return
  }
  const requestId = ++loadRequestId
  loading.value = true
  try {
    const res = await queryAssetInfoScanFailLog({
      page: page.value + 1,
      pageSize: pageSize.value,
      ...scanResultFilterParams(selectedCycleId),
    })
    if (requestId !== loadRequestId) return
    rows.value = res.data?.items ?? []
    total.value = res.data?.totalCount ?? rows.value.length
    if (res.success === false) {
      warnToast(res.message || t('assetScanFailLog.loadError'))
    }
  } catch (err) {
    if (requestId !== loadRequestId) return
    clearRows()
    warnToast(readApiFailure(err) || t('assetScanFailLog.loadError'))
  } finally {
    if (requestId === loadRequestId) loading.value = false
  }
}

function reloadFromFirstPage() {
  page.value = 0
  void load()
}

function resetFilters() {
  isMatteLabel.value = false
  factoryId.value = null
  warehouseId.value = null
  orderCode.value = null
  dates.value = null
  scanBy.value = null
  method.value = null
  scanResult.value = null
  vatNo.value = ''
  appliedVatNo = ''
  responsibleUnit.value = ''
  appliedResponsibleUnit = ''
  warehouseOptions.value = []
  orderCodeOptions.value = []
  orderCodesLoadedFor = null
  resetWPositionFilter()
  resetScanWPositionFilter()
}

function onCycleChange() {
  // Filters are unavailable when no cycle is picked; drop them (and close the drawer) so they cannot linger.
  if (cycleId.value == null) {
    resetFilters()
    commitFilters()
    filterDrawerVisible.value = false
  }
  reloadFromFirstPage()
}

/** Clear every filter except the cycle, then reload from the first page. */
function onResetFilters() {
  resetFilters()
  commitFilters()
  reloadFromFirstPage()
}

function closeFilterDrawer() {
  filterDrawerVisible.value = false
}

function hasScanImage(row: ViewAssetInfoScanFailLog) {
  return Boolean(row.imageUrl?.trim())
}

function scanRowClass(row: ViewAssetInfoScanFailLog) {
  return hasScanImage(row) ? 'scan-row-has-image' : undefined
}

function hideScanImage() {
  imageDialogVisible.value = false
  selectedCustomer.value = null
}

function onScanRowSelect(event: DataTableRowSelectEvent<ViewAssetInfoScanFailLog>) {
  if (!hasScanImage(event.data)) {
    hideScanImage()
    return
  }
  imageDialogVisible.value = true
}

function onPage(event: { page: number; rows: number }) {
  hideScanImage()
  page.value = event.page
  pageSize.value = event.rows
  void load()
}
</script>

<template>
  <div class="asset-scan-results-page page-fill gap-3 overflow-hidden" :style="{ paddingBottom: 'var(--safe-bottom)' }">
    <div class="scan-result-toolbar flex flex-wrap items-center justify-between gap-2 pt-2">
      <div class="flex-1 w-full">
        <FloatLabel class="md:w-full md:min-w-70 md:max-w-70">
          <Select input-id="scan-result-cycle" v-model="cycleId" :options="cycleOptions" option-label="label"
            option-value="value" show-clear class="w-full" :loading="loadingCycles" @before-show="loadCycleOptions"
            @update:model-value="onCycleChange" />
          <label for="scan-result-cycle">{{ t('assetScanFailLog.cycle') }}</label>
        </FloatLabel>
      </div>
      <template v-if="cycleId != null">
        <FloatLabel>
          <DatePicker input-id="scan-result-scan-at" v-model="dates" selection-mode="range" :manual-input="false"
            date-format="dd/mm/yy" show-clear showIcon @update:model-value="onScanDatesChange" />
          <label for="scan-result-scan-at">{{ t('assetScanFailLog.scanAt') }}</label>
        </FloatLabel>
        <div class="scan-result-toolbar-actions flex shrink-0 items-center gap-2">
          <Button icon="pi pi-filter-fill" size="small" :aria-label="t('assetScanFailLog.filtersTitle')" outlined
            @click="filterDrawerVisible = true" />
          <Button icon="pi pi-refresh" size="small" severity="secondary" outlined
            :aria-label="t('assetScanFailLog.resetFiltersTitle')" @click="onResetFilters" />
          <Button icon="pi pi-file-excel" size="small" :aria-label="t('assetScanFailLog.exportTitle')"
            :loading="exporting" :disabled="exporting" @click="onExportExcel" />
        </div>
      </template>
    </div>

    <Drawer v-model:visible="filterDrawerVisible" position="right" :header="t('assetScanFailLog.filtersTitle')"
      :style="{ width: 'min(20rem, 96vw)' }" @hide="onDrawerHide">
      <div class="flex items-center gap-2 text-sm">
        <div class="flex flex-col gap-2">
          <div class="flex items-center gap-2">
            <Checkbox v-model="isMatteLabel" :binary="true" input-id="scan-result-is-matte-label" />
            <label for="scan-result-is-matte-label" class="cursor-pointer select-none whitespace-nowrap">
              {{ t('assetScanFailLog.isMatteLabel') }}
            </label>
          </div>
        </div>
        <div class="justify-end self-end ml-auto">
          <Button icon="pi pi-search" size="small" :label="t('common.search')" :aria-label="t('common.search')"
            @click="closeFilterDrawer" />
        </div>
      </div>
      <div class="grid grid-cols-1 gap-3 pt-3 md:grid-cols-1">
        <FloatLabel class="w-full">
          <IconField>
            <InputText id="scan-result-vat-no" v-model="vatNo" class="w-full" autocomplete="off"
              @keyup.enter="closeFilterDrawer" />
            <InputIcon v-if="vatNo" class="cursor-pointer" @click="vatNo = ''">
              <i class="pi pi-times" />
            </InputIcon>
          </IconField>
          <label for="scan-result-vat-no">{{ t('assetScanFailLog.vatNo') }}</label>
        </FloatLabel>
        <FloatLabel class="w-full">
          <Select input-id="scan-result-order-code" v-model="orderCode" :options="orderCodeOptions" option-label="label"
            option-value="value" show-clear filter class="w-full" :loading="loadingOrderCodes"
            @before-show="loadOrderCodeOptions" />
          <label for="scan-result-order-code">{{ t('assetScanFailLog.orderCode') }}</label>
        </FloatLabel>
        <FloatLabel class="w-full">
          <Select input-id="scan-result-scan-wPosition" v-model="scanWPosition" :options="scanWPositionOptions"
            option-label="label" option-value="value" show-clear filter class="w-full" :loading="loadingScanWPosition"
            @before-show="loadScanWPositionOptions" />
          <label for="scan-result-scan-wPosition">{{ t('assetScanFailLog.scanWPosition') }}</label>
        </FloatLabel>
        <FloatLabel class="w-full">
          <Select input-id="scan-result-method" v-model="method" :options="methodOptions" option-label="label"
            option-value="value" show-clear class="w-full" />
          <label for="scan-result-method">{{ t('assetScanFailLog.method') }}</label>
        </FloatLabel>
        <FloatLabel class="w-full">
          <Select input-id="scan-result-scan-by" v-model="scanBy" :options="scanByOptions" option-label="label"
            option-value="value" show-clear filter class="w-full" :loading="loadingScanBy"
            @before-show="loadScanByOptions" />
          <label for="scan-result-scan-by">{{ t('assetScanFailLog.scanName') }}</label>
        </FloatLabel>
      </div>
    </Drawer>

    <div class="page-fill-panel table-wrap-fill rounded-2xl border border-line bg-white p-2 shadow-panel">
      <DataTable :value="loading ? skeletonRows : rows" :class="{ 'table-skeleton': loading }" lazy paginator scrollable
        scroll-height="flex" :rows="pageSize" :total-records="total" :first="page * pageSize"
        :paginator-template="paginatorTemplate" :current-page-report-template="pageReportTemplate"
        :rowsPerPageOptions="[50, 100, 200]" :page-link-size="pageLinks" dataKey="id" :row-class="scanRowClass"
        v-model:selection="selectedCustomer" :selection-mode="loading ? undefined : 'single'"
        @row-select="onScanRowSelect" @row-unselect="hideScanImage" @page="onPage">
        <template #empty>
          <div class="table-empty flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-muted">
            <i class="pi pi-inbox text-[1.75rem]" />
            <template v-if="cycleId == null">
              <p class="m-0 font-semibold text-ink">{{ t('assetScanFailLog.selectCycleTitle') }}</p>
              <p class="m-0">{{ t('assetScanFailLog.selectCycleHint') }}</p>
            </template>
            <template v-else>
              <p class="m-0 font-semibold text-ink">{{ t('assetScanFailLog.emptyTitle') }}</p>
              <p class="m-0">{{ t('assetScanFailLog.emptyHint') }}</p>
            </template>
          </div>
        </template>
        <Column field="vatNo" :header="t('assetScanFailLog.vatNo')" :header-style="{ 'padding': '0.5rem 0.75rem' }"
          header-class="!w-60 !max-w-60 !whitespace-normal" body-class="!w-60 !max-w-60 !whitespace-normal break-all" />
        <Column field="scanOrg" :header="t('assetScanFailLog.orderCode')">
          <template #body="{ data }">
            <span v-if="!loading">{{ data.scanOrg || '—' }}</span>
          </template>
        </Column>
        <Column field="scanWPosition" :header="t('assetScanFailLog.scanWPosition')"
          :header-style="{ 'padding': '0.5rem 0.75rem' }">
          <template #body="{ data }">
            <span v-if="!loading">{{ data.scanWPosition || '—' }}</span>
          </template>
        </Column>
        <Column field="method" :header="t('assetScanFailLog.method')" :header-style="{ 'padding': '0.5rem 0.75rem' }"
          header-class="!max-w-30 !whitespace-normal" />
        <Column field="createdName" :header="t('assetScanFailLog.scanName')"
          :header-style="{ 'padding': '0.5rem 0.75rem' }">
          <template #body="{ data }">
            <span v-if="!loading">{{ data.createdName || '—' }}</span>
          </template>
        </Column>
        <Column field="createdAt" :header="t('assetScanFailLog.scanAt')"
          :header-style="{ 'padding': '0.5rem 0.75rem' }">
          <template #body="{ data }">
            <span v-if="!loading && !data.createdAt">—</span>
            <div v-else class="flex flex-col whitespace-nowrap leading-tight">
              <span>{{ scanAtParts(data.createdAt).date }}</span>
              <span>{{ scanAtParts(data.createdAt).time }}</span>
            </div>
          </template>
        </Column>
      </DataTable>
      <Dialog v-model:visible="imageDialogVisible" dismissable-mask :show-header="false"
        :style="{ width: 'min(24rem, 92vw)' }" @hide="hideScanImage">
        <div class="flex items-center justify-center pt-5">
          <img v-if="selectedCustomer?.imageUrl" :src="selectedCustomer.imageUrl" alt=""
            class="block max-h-[70vh] max-w-full object-contain" />
        </div>
      </Dialog>
    </div>
  </div>
</template>
