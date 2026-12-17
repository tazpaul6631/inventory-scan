<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useToast } from 'primevue/usetoast'
import Button from '@/components/ui/AppButton.vue'
import InputNumber from '@/components/ui/AppInputNumber.vue'
import InputText from '@/components/ui/AppInputText.vue'
import Select from '@/components/ui/AppSelect.vue'
import FloatLabel from '@/components/ui/AppFloatLabel.vue'
import Dialog from '@/components/ui/AppDialog.vue'
import DataTable from 'primevue/datatable'
import Column from 'primevue/column'
import { useScan } from '@/composables/useScan'
import { useBarcodeWedge } from '@/composables/useBarcodeWedge'
import {
  cancelLiveScan,
  isScanCanceled,
  scanNativeOnly,
  scanOnceLive,
} from '@/adapters/barcode'
import { isNative } from '@/adapters/platform'
import { useAuthStore } from '@/stores/auth'
import { useNetworkStore } from '@/stores/network'
import {
  createAiScanResult,
  createScanFailLog,
  getAssetInfoScanBaseList,
} from '@/services/api/asset'
import { readApiFailure } from '@/services/api/error'
import type { AssetQueryResultRequest } from '@/types/api'
import { classifyCorrectLocationScan } from '@/services/offline/classifyCorrectLocation'
import { appendScanLiveLog } from '@/services/scan-live-log'
import {
  captureEvidencePhoto,
  discardEvidenceFile,
  type CapturedEvidence,
} from '@/services/evidence-photo'
import { insertEvidenceMedia } from '@/services/repositories/media'
import { readBinaryFile } from '@/storage/files'
import {
  countOfflineAssetScans,
  countAllPendingSyncItems,
  diagnoseOfflineWarehouseUnitCounts,
  deleteScanCommandsWithMedia,
  enqueueScanCommand,
  getOfflineFactoryName,
  getOfflineFactoryTenantId,
  getOfflineWarehouseName,
  listOfflineAssetScans,
  listOfflineAssetProgressBuckets,
  listOfflineOrganizations,
  listOfflinePositions,
  countOfflineUnknownScanCodes,
  listOfflineUnknownScanCodes,
  listOfflineWarehouses,
  type OfflineUnknownScanFilters,
  localStatusFromScanResult,
  lookupOfflineAssetScansByVatNo,
  markScanCommandSynced,
  organizationOwnsOrderCode,
  deleteOfflineAssetScansByLocation,
  mergeAssetScanPageFromServer,
  mergeScanFlags,
  statusFromScanFlags,
  updateOfflineAssetScanProgress,
  type OfflineAssetScanFilters,
  type OfflineAssetProgressBucket,
  type OfflineAssetScanItem,
  type OfflineLocalScanStatus,
  type OfflineScanCommandPayload,
  type OfflineScanListFilter,
  type OfflineUnknownScanCode,
} from '@/services/repositories/offline-catalog'
import { useOfflineScanCommandSync } from '@/composables/useOfflineScanCommandSync'
import { usePositionHub } from '@/composables/usePositionHub'
import { normalizeVatNo } from '@/utils/format'
import { formatVietnamDateTime } from '@/utils/localDateTime'
import { speakImportantText, ttsLangFromLocale } from '@/utils/speakImportantText'
import type { AiScanResultCode, ViewAssetInfoScanResult } from '@/types/api'
import type { ScanDirection, ScanResult } from '@/types'

type ScanRowStatus =
  | 'pending'
  | 'success'
  | 'duplicate'
  | 'notFound'
  | 'wrongFactory'
  | 'wrongWarehouse'
  | 'wrongOrganization'
  | 'wrongWposition'
type ResultStatus = Exclude<ScanRowStatus, 'pending'>

interface ScanTableRow {
  id?: string
  sticker: string
  qty: string
  name: string
  orderCode: string
  originalWposition: string
  status: ScanRowStatus
  wPositionId?: number
  factoryId?: number
  warehouseId?: number
  asset?: ViewAssetInfoScanResult
}

const TO_CHECK_PAGE_SIZE = 100
const AREA_SUMMARY_LIMIT = 200

const { t, locale } = useI18n()
const toast = useToast()
const { session } = storeToRefs(useAuthStore())
const { online } = storeToRefs(useNetworkStore())
const {
  syncAppliedGroup,
  stop: stopPositionHub,
  on: onPositionHub,
  off: offPositionHub,
  onResync: onPositionHubResync,
  bindAppResume,
  unbindAppResume,
} = usePositionHub()

/** BE Clients.Group.SendAsync name (default ReceiveAssetScan). */
const POSITION_HUB_PUSH_EVENT = (
  import.meta.env.VITE_SIGNALR_POSITION_EVENT || 'ReceiveAssetScan'
).trim()

let offPositionHubResync: (() => void) | null = null
let resyncFetchInFlight = false

/**
 * Keep SignalR desired group in sync with applied filter.
 * Offline: still set desiredGroup (hub resumeSync joins later) — do NOT stop().
 */
async function syncPositionHubFromAppliedFilter() {
  if (!session.value) {
    await syncAppliedGroup(null)
    return
  }
  const factoryIdNum = session.value.factoryId
  const cycleIdNum = session.value.cycleId
  const warehouseIdNum = warehouse.value ? Number(warehouse.value) : NaN
  const wPositionIdNum = position.value ? Number(position.value) : NaN
  if (
    factoryIdNum == null ||
    cycleIdNum == null ||
    !Number.isFinite(warehouseIdNum) ||
    !Number.isFinite(wPositionIdNum)
  ) {
    await syncAppliedGroup(null)
    return
  }
  await syncAppliedGroup({
    factoryId: factoryIdNum,
    warehouseId: warehouseIdNum,
    wPositionId: wPositionIdNum,
    cycleId: cycleIdNum,
  })
}

/** Merge getbaselist into SQLite then reload UI (single-flight). */
function runPositionBaseListResync(reason: string) {
  if (!online.value || !session.value) return
  if (!position.value?.trim()) return
  if (resyncFetchInFlight) return
  resyncFetchInFlight = true
  void (async () => {
    try {
      await fetchAndMergeBaseListForAppliedFilters()
      await loadToCheckAssets(true)
    } catch (err) {
      console.warn(`[positionHub] ${reason} refetch failed`, err)
    } finally {
      resyncFetchInFlight = false
    }
  })()
}

/**
 * After hub reconnect/resume: refresh position scope from BE.
 * Skip while offline commands are still pending — sync finished will merge instead.
 */
function handlePositionHubResync() {
  if (!online.value || !session.value) return
  if (!position.value?.trim()) return
  void (async () => {
    await refreshPendingSyncCount()
    if (pendingSyncCount.value > 0 || syncBusy.value) {
      console.info('[positionHub] resync skipped — pending offline sync')
      return
    }
    runPositionBaseListResync('resync')
  })()
}

type ReceiveAssetScanPayload = {
  factoryId?: number
  warehouseId?: number
  wPositionId?: number
  cycleId?: number
  vatNo?: string | null
  isComplete?: boolean | null
  isSuccess?: boolean | null
  isWarning?: boolean | null
  isError?: boolean | null
}

function parseReceiveAssetScanPayload(raw: unknown): ReceiveAssetScanPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return raw as ReceiveAssetScanPayload
}

function receiveScanMatchesAppliedGroup(payload: ReceiveAssetScanPayload): boolean {
  const factoryIdNum = session.value?.factoryId
  const cycleIdNum = session.value?.cycleId
  const warehouseIdNum = warehouse.value ? Number(warehouse.value) : NaN
  const wPositionIdNum = position.value ? Number(position.value) : NaN
  if (
    factoryIdNum == null ||
    cycleIdNum == null ||
    !Number.isFinite(warehouseIdNum) ||
    !Number.isFinite(wPositionIdNum)
  ) {
    return false
  }
  return (
    payload.factoryId === factoryIdNum &&
    payload.cycleId === cycleIdNum &&
    payload.warehouseId === warehouseIdNum &&
    payload.wPositionId === wPositionIdNum
  )
}

function rowMatchesReceiveLocation(row: ScanTableRow, payload: ReceiveAssetScanPayload): boolean {
  const rowWh = rowWarehouseId(row)
  const rowPos = row.wPositionId ?? row.asset?.wPositionId
  if (payload.warehouseId != null && rowWh != null && rowWh !== payload.warehouseId) return false
  if (payload.wPositionId != null && rowPos != null && rowPos !== payload.wPositionId) return false
  return true
}

function qtyFromReceiveScan(row: ScanTableRow, payload: ReceiveAssetScanPayload): number {
  const { count, expect } = parseQty(row.qty ?? '0/1')
  if (count > 0) return count
  if (payload.isComplete) return Math.max(1, expect)
  return Math.max(1, expect)
}

/** Buffer hub pushes; drain UI-first then SQLite with gaps for weak devices. */
const pendingReceiveScans: ReceiveAssetScanPayload[] = []
let receiveScanDrainRunning = false
const RECEIVE_SCAN_DRAIN_GAP_MS = 80

function enqueueReceiveAssetScan(raw: unknown): void {
  const payload = parseReceiveAssetScanPayload(Array.isArray(raw) ? raw[0] : raw)
  if (!payload) return
  const vatNo = payload.vatNo?.trim()
  if (!vatNo) return
  payload.vatNo = vatNo
  const idx = pendingReceiveScans.findIndex((item) => item.vatNo?.trim() === vatNo)
  if (idx >= 0) pendingReceiveScans[idx] = payload
  else pendingReceiveScans.push(payload)
  scheduleReceiveScanDrain()
}

function scheduleReceiveScanDrain(): void {
  if (receiveScanDrainRunning) return
  receiveScanDrainRunning = true
  void (async () => {
    try {
      while (pendingReceiveScans.length > 0) {
        const payload = pendingReceiveScans.shift()
        if (!payload) continue
        try {
          await applyReceiveAssetScanBuffered(payload)
        } catch (err) {
          console.warn('[positionHub] ReceiveAssetScan apply failed', err)
        }
        if (pendingReceiveScans.length > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, RECEIVE_SCAN_DRAIN_GAP_MS))
        }
      }
    } finally {
      receiveScanDrainRunning = false
      if (pendingReceiveScans.length > 0) scheduleReceiveScanDrain()
    }
  })()
}

/** RAM UI update only — never touches SQLite. */
function applyReceiveScanUi(
  matches: ScanTableRow[],
  status: OfflineLocalScanStatus,
  count: number,
): void {
  const scanBy = session.value?.userId?.trim() || null
  const primary = matches[0]
  if (!primary) return
  const expect = parseQty(primary.qty ?? '0/1').expect
  const qty = formatQty(count, expect)
  const idSet = new Set(matches.map((row) => row.id).filter((id): id is string => Boolean(id)))
  const sticker = primary.sticker.trim()
  let effective: ScanRowStatus = status as ScanRowStatus

  for (const match of matches) {
    effective = applyLocalScanProgress(match, status, qty, scanBy)
  }
  for (const row of toCheckItems.value) {
    if (row.id && idSet.has(row.id)) {
      effective = applyLocalScanProgress(row, status, qty, scanBy)
      continue
    }
    if (
      row.sticker.trim() === sticker &&
      rowMatchesReceiveLocation(row, {
        warehouseId: primary.warehouseId ?? primary.asset?.warehouseId,
        wPositionId: primary.wPositionId ?? primary.asset?.wPositionId,
      })
    ) {
      effective = applyLocalScanProgress(row, status, qty, scanBy)
      if (row.id) idSet.add(row.id)
    }
  }

  if (listFilter.value === 'pending' && effective !== 'pending') {
    toCheckItems.value = toCheckItems.value.filter((row) => {
      if (row.id && idSet.has(row.id)) return false
      return !(
        row.sticker.trim() === sticker &&
        rowMatchesReceiveLocation(row, {
          warehouseId: primary.warehouseId ?? primary.asset?.warehouseId,
          wPositionId: primary.wPositionId ?? primary.asset?.wPositionId,
        })
      )
    })
  } else if (listFilter.value === 'scanned' && effective === 'pending') {
    toCheckItems.value = toCheckItems.value.filter((row) => {
      if (row.id && idSet.has(row.id)) return false
      return row.sticker.trim() !== sticker
    })
  }
}

async function applyReceiveAssetScanBuffered(payload: ReceiveAssetScanPayload): Promise<void> {
  if (!receiveScanMatchesAppliedGroup(payload)) return

  const vatNo = payload.vatNo?.trim()
  if (!vatNo) return

  const status = statusFromScanFlags(payload)
  if (!status || status === 'pending') return

  let matches = toCheckItems.value.filter(
    (row) => row.sticker.trim() === vatNo && rowMatchesReceiveLocation(row, payload),
  )

  const count = matches.length
    ? qtyFromReceiveScan(matches[0]!, payload)
    : Math.max(1, 1)

  // 1) UI first so weak phones show progress even if SQLite is busy.
  if (matches.length) {
    applyReceiveScanUi(matches, status, count)
  }

  // 2) Persist SQLite after (serial via withTransaction queue).
  try {
    if (!matches.length) {
      const cycleId = session.value?.cycleId
      if (cycleId === undefined) return
      const offlineRows = await lookupOfflineAssetScansByVatNo(cycleId, vatNo)
      matches = offlineRows
        .map(mapOfflineItem)
        .filter((row) => rowMatchesReceiveLocation(row, payload))
      if (!matches.length) return
      const persistCount = qtyFromReceiveScan(matches[0]!, payload)
      applyReceiveScanUi(matches, status, persistCount)
      const ids = matches.map((row) => row.id).filter((id): id is string => Boolean(id))
      const scanBy = session.value?.userId?.trim() || null
      await updateOfflineAssetScanProgress(ids, status, persistCount, { scanBy })
      invalidateScanProgressCache()
      await refreshAssetCounts().catch(() => undefined)
      return
    }

    const ids = matches.map((row) => row.id).filter((id): id is string => Boolean(id))
    const scanBy = session.value?.userId?.trim() || null
    await updateOfflineAssetScanProgress(ids, status, count, { scanBy })
    invalidateScanProgressCache()
    await refreshAssetCounts().catch(() => undefined)
    if (locationDialogOpen.value && draftWarehouse.value) {
      void loadLocationFilters(draftWarehouse.value)
    }
  } catch (err) {
    console.warn('[positionHub] ReceiveAssetScan persist failed (UI kept)', err)
  }
}

/** SignalR callback: enqueue only — never touch SQLite here. */
function onPositionHubPush(...args: unknown[]) {
  try {
    const data = args.length <= 1 ? args[0] : args
    console.log('Receive Asset Scan:', data)
    enqueueReceiveAssetScan(data)
  } catch (err) {
    console.warn('[positionHub] ReceiveAssetScan enqueue failed', err)
  }
}

const direction = ref<ScanDirection>('in')
const { remember } = useScan(direction)
const checking = ref(false)
const savingCode = ref(false)
const submittingResult = ref(false)
const liveScanOpen = ref(false)
const LIVE_SCAN_ELEMENT_ID = 'scan-page-live-reader'

async function closeLiveScanOverlay() {
  liveScanOpen.value = false
  await cancelLiveScan().catch(() => undefined)
}

async function scanWithLiveFallback(): Promise<ScanResult> {
  liveScanOpen.value = true
  await nextTick()
  try {
    return await scanOnceLive(LIVE_SCAN_ELEMENT_ID)
  } finally {
    await closeLiveScanOverlay()
  }
}
const warehouse = ref<string | null>(null)
const position = ref<string | null>(null)
const organization = ref<string | null>(null)
const draftWarehouse = ref<string | null>(null)
const draftPosition = ref<string | null>(null)
const draftOrganization = ref<string | null>(null)
const positionLabel = ref<string | null>(null)
const organizationLabel = ref<string | null>(null)
const responsibleUnit = ref<string | null>(null)
const draftResponsibleUnit = ref<string | null>(null)
const locationDialogOpen = ref(false)
const warehouseOptions = ref<{ label: string; value: string }[]>([])
const positionOptions = ref<{ label: string; value: string; complete: boolean }[]>([])
const organizationOptions = ref<{ label: string; value: string; complete: boolean }[]>([])
const responsibleUnitOptions = ref<{ label: string; value: string }[]>([])

type OrgCatalogItem = { label: string; value: string; name: string; code: string }
type PositionCatalogItem = { label: string; value: string }
type ProgressCount = { total: number; scanned: number }

type ScanProgressCache = {
  key: string
  buckets: OfflineAssetProgressBucket[]
  orgKeys: Map<string, Set<string>>
  positionIds: Set<number>
  positionCatalog: PositionCatalogItem[]
  organizationCatalog: OrgCatalogItem[]
}

type TickIndex = {
  progressKey: string
  unit: string
  positionCounts: Map<number, ProgressCount>
  positionCountsByOrg: Map<string, Map<number, ProgressCount>>
  orgChildren: Map<string, Set<number>>
  orgComplete: Map<string, boolean>
  /** Folded order codes for the selected responsible unit (or every unit). */
  orderCodes: Set<string>
  /** Position totals keyed by folded order_code, including codes absent from the catalog. */
  positionCountsByOrderFold: Map<string, Map<number, ProgressCount>>
  /** order_code at a position that did not match an organization name or code. */
  unmatchedOrdersByPosition: Map<number, Map<string, string>>
  /** Same unmatched codes for the whole responsible-unit filter, before a position is chosen. */
  unmatchedOrders: Map<string, string>
}

let scanProgressCache: ScanProgressCache | null = null
let scanProgressInflight: Promise<ScanProgressCache | null> | null = null
let scanProgressEpoch = 0
let tickIndex: TickIndex | null = null
let locationFilterLoadId = 0
let locationOptionsKey: string | null = null
let suppressDraftFilterWatch = 0
let responsibleUnitLoadId = 0

function scanProgressKey(cycleId: number, factoryIdValue: number, warehouseId: number) {
  return `${cycleId}|${factoryIdValue}|${warehouseId}`
}

function invalidateScanProgressCache() {
  scanProgressEpoch += 1
  scanProgressCache = null
  scanProgressInflight = null
  tickIndex = null
  locationOptionsKey = null
}

async function ensureScanProgress(warehouseId: string | null): Promise<ScanProgressCache | null> {
  const cycleId = session.value?.cycleId
  const fid = factoryId.value
  const whId = warehouseId ? Number(warehouseId) : NaN
  if (cycleId === undefined || fid === undefined || Number.isNaN(whId)) return null
  const key = scanProgressKey(cycleId, fid, whId)
  const epoch = scanProgressEpoch
  if (scanProgressCache?.key === key) return scanProgressCache
  if (scanProgressInflight) {
    const pending = await scanProgressInflight
    if (epoch !== scanProgressEpoch) return null
    if (pending?.key === key) return pending
  }
  const run = (async (): Promise<ScanProgressCache | null> => {
    const [buckets, orgs, positions] = await Promise.all([
      listOfflineAssetProgressBuckets({ cycleId, factoryId: fid, warehouseId: whId }),
      listOfflineOrganizations(fid),
      listOfflinePositions(fid, whId),
    ])
    const orgKeys = new Map<string, Set<string>>()
    const organizationCatalog: OrgCatalogItem[] = []
    for (const org of orgs) {
      const name = org.name?.trim() || ''
      const code = org.code?.trim() || ''
      const mapKey = name || code
      if (!mapKey) continue
      const keys = orgKeys.get(mapKey) ?? new Set<string>()
      if (name) keys.add(name)
      if (code) keys.add(code)
      orgKeys.set(mapKey, keys)
      organizationCatalog.push({ label: mapKey, value: mapKey, name, code })
    }
    const positionIds = new Set<number>()
    const positionCatalog: PositionCatalogItem[] = []
    for (const position of positions) {
      const id = Number(position.id)
      if (!Number.isFinite(id)) continue
      positionIds.add(id)
      const label = position.wposition?.trim() || ''
      if (!label) continue
      positionCatalog.push({ label, value: String(id) })
    }
    return { key, buckets, orgKeys, positionIds, positionCatalog, organizationCatalog }
  })()
  scanProgressInflight = run
  try {
    const result = await run
    if (epoch !== scanProgressEpoch) return null
    if (result && scanProgressInflight === run) scanProgressCache = result
    return result
  } finally {
    if (scanProgressInflight === run) scanProgressInflight = null
  }
}

function cachedScanProgress(warehouseId: string | null): ScanProgressCache | null {
  const cycleId = session.value?.cycleId
  const fid = factoryId.value
  const whId = warehouseId ? Number(warehouseId) : NaN
  if (cycleId === undefined || fid === undefined || Number.isNaN(whId)) return null
  return scanProgressCache?.key === scanProgressKey(cycleId, fid, whId) ? scanProgressCache : null
}
const loadingWarehouses = ref(false)
const loadingPositions = ref(false)
const loadingOrganizations = ref(false)
const loadingResponsibleUnits = ref(false)
const loadingAssets = ref(false)
/** True while Apply commits filters and reloads the list (keeps UI responsive feedback). */
const applyingLocation = ref(false)
const positionOverlayStyle = ref<Record<string, string>>({})
const organizationOverlayStyle = ref<Record<string, string>>({})
const manual = ref('')
const manualDialogOpen = ref(false)
const pendingEvidence = ref<CapturedEvidence | null>(null)
const capturingEvidence = ref(false)
/** Skip discarding draft photo when dialog closes after a successful submit. */
let manualCloseAfterSubmit = false
const sessionItems = ref<ScanResult[]>([])
const resultOpen = ref(false)
const resultStatus = ref<ResultStatus>('success')
const resultSticker = ref('')
const resultName = ref('')
const resultCount = ref<number | null>(1)
const resultExpect = ref(1)
const resultScanMin = ref(1)
const resultOriginalFactory = ref('')
const resultOriginalWarehouse = ref('')
const resultOriginalPosition = ref('')
const resultOriginalOrg = ref('')
type ResultWrongOption = { label: string; value: string; row: ScanTableRow }
const resultWrongOptions = ref<ResultWrongOption[]>([])
const resultWrongPickId = ref<string | null>(null)
const loadingWrongOptions = ref(false)
/** Normalized vatNo for the open result dialog. Options reload on each select open. */
const resultLookupVat = ref('')
/** Same-factory wrong location: select first, no Dup/Wrong color until pick. */
const resultAwaitingPositionPick = ref(false)
/** Opened via needsPositionPick flow (Select stays after branching to Dup/Wrong). */
const resultFromPositionPick = ref(false)
/** Success/Exist with multiple locations: gray Select first. */
const resultMultiLocationPick = ref(false)
const resultAwaitingMultiPick = ref(false)
/** After multi pick: whether chosen row matches current filters (UI green/yellow vs red). */
const resultFilterMatched = ref(true)
/** Method for deferred submit after result dialog confirm (Scan / KeyInput). */
const pendingSubmitMethod = ref<string | null>(null)
const areaSummaryOpen = ref(false)
const loadingAreaSummary = ref(false)
const areaSummaryUnknownItems = ref<OfflineUnknownScanCode[]>([])
const unknownBadgeCount = ref(0)
const pendingSyncCount = ref(0)
const { startSync, busy: syncBusy, phase: syncPhase } = useOfflineScanCommandSync()
const toCheckItems = ref<ScanTableRow[]>([])
const listFilter = ref<OfflineScanListFilter>('all')
const assetsOffset = ref(0)
const assetsHasMore = ref(false)
const assetsTotal = ref(0)
const assetsPending = ref(0)
const assetsScanned = ref(0)
const loadingMoreAssets = ref(false)
const tableWrapRef = ref<HTMLElement | null>(null)
let tableScrollEl: HTMLElement | null = null
let listLoadId = 0

const factoryId = computed(() => session.value?.factoryId)

const listFilterOptions = computed(() => [
  { label: t('scan.filterAll'), value: 'all' as const, count: assetsTotal.value },
  { label: t('scan.filterPending'), value: 'pending' as const, count: assetsPending.value },
  { label: t('scan.filterScanned'), value: 'scanned' as const, count: assetsScanned.value },
])

const filterDisabled = computed(
  () => !warehouse.value || !(position.value || organization.value || responsibleUnit.value),
)

function formatQty(count: number, expect: number) {
  return `${count}/${expect}`
}

/** Format stored epoch/ISO as Vietnam local time (UTC+7). */
function formatVnTime(value: string | number | null | undefined): string {
  if (value == null || value === '') return ''
  const asNumber = typeof value === 'number' ? value : Number(value)
  const date = Number.isFinite(asNumber) ? new Date(asNumber) : new Date(String(value))
  if (Number.isNaN(date.getTime())) return String(value)
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(date)
}

function currentScanFilters(): OfflineAssetScanFilters | null {
  const fid = factoryId.value
  const cycleId = session.value?.cycleId
  const warehouseId = warehouse.value ? Number(warehouse.value) : NaN
  const wPositionId = position.value ? Number(position.value) : NaN
  const organizationName = organization.value?.trim() || null
  const hasPosition = !Number.isNaN(wPositionId)
  const hasOrganization = Boolean(organizationName)
  const unitName = responsibleUnit.value?.trim() || null
  if (
    fid === undefined ||
    cycleId === undefined ||
    (!hasPosition && !hasOrganization && !unitName)
  ) {
    return null
  }
  return {
    cycleId,
    factoryId: fid,
    ...(Number.isNaN(warehouseId) ? {} : { warehouseId }),
    ...(hasPosition ? { wPositionId } : {}),
    ...(organizationName ? { name: organizationName } : {}),
    ...(unitName ? { responsibleUnit: unitName } : {}),
  }
}

function unknownScanFiltersFromCurrent(): OfflineUnknownScanFilters | null {
  const filters = currentScanFilters()
  if (!filters || filters.warehouseId == null) return null
  return {
    cycleId: filters.cycleId,
    factoryId: filters.factoryId,
    warehouseId: filters.warehouseId,
    ...(filters.wPositionId != null ? { wPositionId: filters.wPositionId } : {}),
    ...(filters.name?.trim() ? { orderCode: filters.name.trim() } : {}),
  }
}

/** Compact badge text for large counts (keeps icon button readable up to 10k+). */
function formatUnknownBadge(count: number): string {
  if (count <= 0) return ''
  if (count < 1000) return String(count)
  if (count < 10000) {
    const rounded = Math.round(count / 100) / 10
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}k`
  }
  return '9.9k+'
}

const unknownBadgeLabel = computed(() => formatUnknownBadge(unknownBadgeCount.value))
const pendingSyncBadgeLabel = computed(() => formatUnknownBadge(pendingSyncCount.value))
const canStartSync = computed(
  () => online.value && pendingSyncCount.value > 0 && !syncBusy.value,
)

async function refreshUnknownBadgeCount() {
  const params = unknownScanFiltersFromCurrent()
  if (!params || !canScan.value) {
    unknownBadgeCount.value = 0
    return
  }
  try {
    unknownBadgeCount.value = await countOfflineUnknownScanCodes(params)
  } catch {
    unknownBadgeCount.value = 0
  }
}

async function refreshPendingSyncCount() {
  const cycleId = session.value?.cycleId
  if (cycleId === undefined) {
    pendingSyncCount.value = 0
    return
  }
  try {
    pendingSyncCount.value = await countAllPendingSyncItems(cycleId)
  } catch {
    pendingSyncCount.value = 0
  }
}

async function openScanCommandSync() {
  if (scanActionBusy.value && !syncBusy.value) return
  if (!canStartSync.value) {
    if (!online.value) {
      toast.add({
        severity: 'warn',
        summary: t('scan.syncOffline'),
        life: 2500,
        closable: false,
      })
    }
    return
  }
  await startSync(session.value?.cycleId)
  await refreshPendingSyncCount()
  await refreshUnknownBadgeCount()
}

function mapOfflineItem(item: OfflineAssetScanItem): ScanTableRow {
  const expect = item.count || 1
  const fromFlags = statusFromScanFlags(item)
  const raw = fromFlags ?? item.localScanStatus
  const status: ScanRowStatus =
    raw === 'success' ||
      raw === 'duplicate' ||
      raw === 'notFound' ||
      raw === 'wrongFactory' ||
      raw === 'wrongWarehouse' ||
      raw === 'wrongOrganization' ||
      raw === 'wrongWposition'
      ? raw
      : 'pending'
  const scannedCount =
    status === 'pending'
      ? 0
      : item.localScanQty != null
        ? item.localScanQty
        : item.scanCount != null
          ? item.scanCount
          : expect
  return {
    id: item.id,
    sticker: item.vatNo?.trim() || '',
    qty: formatQty(scannedCount, expect),
    name: item.materialName?.trim() || '',
    orderCode: item.orderCode?.trim() || '',
    originalWposition: item.wPosition?.trim() || '',
    status,
    wPositionId: item.wPositionId,
    factoryId: item.factoryId,
    warehouseId: item.warehouseId,
    asset: item,
  }
}

function clearAssetCounts() {
  assetsTotal.value = 0
  assetsPending.value = 0
  assetsScanned.value = 0
}

async function refreshAssetCounts() {
  const filters = currentScanFilters()
  if (!filters) {
    clearAssetCounts()
    return
  }
  try {
    const counts = await countOfflineAssetScans(filters)
    assetsTotal.value = counts.total
    assetsPending.value = counts.pending
    assetsScanned.value = counts.scanned
    // Dev-only: explain gaps vs BE for warehouse + responsibleUnit (no org/position).
    if (
      import.meta.env.DEV &&
      filters.warehouseId != null &&
      filters.responsibleUnit?.trim() &&
      !filters.name &&
      filters.wPositionId == null
    ) {
      void diagnoseOfflineWarehouseUnitCounts({
        cycleId: filters.cycleId,
        factoryId: filters.factoryId,
        warehouseId: filters.warehouseId,
        responsibleUnit: filters.responsibleUnit,
      }).then((diag) => {
        console.info('[scan-filter-diag]', {
          appliedTotal: counts.total,
          ...diag,
        })
      })
    }
  } catch {
    clearAssetCounts()
  }
}

async function loadWarehouses() {
  if (loadingWarehouses.value) return
  const fid = factoryId.value
  if (fid === undefined) {
    warehouseOptions.value = []
    return
  }
  loadingWarehouses.value = true
  try {
    const rows = await listOfflineWarehouses(fid)
    warehouseOptions.value = rows
      .map((item) => {
        const name = item.name?.trim() || ''
        return { label: name, value: String(item.id) }
      })
      .filter((item) => item.label)
  } catch (err) {
    warehouseOptions.value = []
    toast.add({
      severity: 'warn',
      summary: readApiFailure(err) || t('auth.invalid'),
      life: 2500,
      closable: false,
    })
  } finally {
    loadingWarehouses.value = false
  }
}

function optionLabel(
  options: { label: string; value: string }[],
  value: string | null,
): string {
  if (!value) return '....'
  return options.find((item) => item.value === value)?.label || value
}

const locationSummary = computed(() => {
  const base = `${optionLabel(warehouseOptions.value, warehouse.value)} -> ${optionLabel(responsibleUnitOptions.value, responsibleUnit.value)} -> ${optionLabel(organizationOptions.value, organization.value)} -> ${optionLabel(positionOptions.value, position.value)}`
  return base
})

const draftLocationEmpty = computed(
  () =>
    !draftWarehouse.value &&
    !draftPosition.value &&
    !draftOrganization.value &&
    !draftResponsibleUnit.value,
)

const canApplyLocation = computed(() => {
  if (draftLocationEmpty.value) return true
  return (
    Boolean(draftWarehouse.value) &&
    Boolean(draftPosition.value || draftOrganization.value || draftResponsibleUnit.value)
  )
})

const canClearDraftLocation = computed(() => !draftLocationEmpty.value)

function onDraftWarehouseChange() {
  suppressDraftFilterWatch += 1
  draftPosition.value = null
  draftOrganization.value = null
  draftResponsibleUnit.value = null
  suppressDraftFilterWatch -= 1
  positionOptions.value = []
  organizationOptions.value = []
  responsibleUnitOptions.value = []
  locationOptionsKey = null
  invalidateScanProgressCache()
  void loadResponsibleUnits()
  if (draftWarehouse.value) void loadLocationFilters(draftWarehouse.value)
}

function clearDraftPositionIfMissing() {
  if (
    draftPosition.value &&
    !positionOptions.value.some((item) => item.value === draftPosition.value)
  ) {
    draftPosition.value = null
  }
}

function refilterLocationOptionsNow() {
  if (suppressDraftFilterWatch) return
  refilterLocationOptions()
}

watch(draftOrganization, () => {
  refilterLocationOptionsNow()
})

watch(draftPosition, () => {
  refilterLocationOptionsNow()
})

watch(draftResponsibleUnit, () => {
  refilterLocationOptionsNow()
})

function scrollTableToTop() {
  if (tableScrollEl) tableScrollEl.scrollTop = 0
}

async function loadToCheckAssets(reset = true) {
  const filters = currentScanFilters()
  if (!filters) {
    listLoadId += 1
    toCheckItems.value = []
    assetsOffset.value = 0
    assetsHasMore.value = false
    clearAssetCounts()
    loadingAssets.value = false
    loadingMoreAssets.value = false
    scrollTableToTop()
    return
  }

  if (reset) {
    listLoadId += 1
    const loadId = listLoadId
    loadingMoreAssets.value = false
    loadingAssets.value = true
    assetsOffset.value = 0
    assetsHasMore.value = false
    toCheckItems.value = []
    scrollTableToTop()
    // Let the loading spinner paint before heavy SQLite work (weak devices).
    await nextTick()
    try {
      const listPromise = listOfflineAssetScans({
        ...filters,
        listFilter: listFilter.value,
        limit: TO_CHECK_PAGE_SIZE,
        offset: 0,
      })
      const countsPromise = countOfflineAssetScans(filters)
      const [{ items, totalCount }, counts] = await Promise.all([listPromise, countsPromise])
      if (loadId !== listLoadId) return
      toCheckItems.value = items.map(mapOfflineItem)
      assetsOffset.value = toCheckItems.value.length
      assetsHasMore.value = assetsOffset.value < totalCount
      assetsTotal.value = counts.total
      assetsPending.value = counts.pending
      assetsScanned.value = counts.scanned
      if (
        import.meta.env.DEV &&
        filters.warehouseId != null &&
        filters.responsibleUnit?.trim() &&
        !filters.name &&
        filters.wPositionId == null
      ) {
        void diagnoseOfflineWarehouseUnitCounts({
          cycleId: filters.cycleId,
          factoryId: filters.factoryId,
          warehouseId: filters.warehouseId,
          responsibleUnit: filters.responsibleUnit,
        }).then((diag) => {
          console.info('[scan-filter-diag]', { appliedTotal: counts.total, ...diag })
        })
      }
      await nextTick()
      if (loadId !== listLoadId) return
      scrollTableToTop()
    } catch (err) {
      if (loadId !== listLoadId) return
      toCheckItems.value = []
      toast.add({
        severity: 'warn',
        summary: readApiFailure(err) || t('auth.invalid'),
        life: 2500,
        closable: false,
      })
    } finally {
      if (loadId === listLoadId) {
        loadingAssets.value = false
        loadingMoreAssets.value = false
      }
    }
    return
  }

  if (loadingMoreAssets.value || loadingAssets.value || !assetsHasMore.value) return
  const loadId = listLoadId
  loadingMoreAssets.value = true
  try {
    // Skip COUNT on load-more — chip totals already known; avoids full-table scan each page.
    const knownTotal =
      listFilter.value === 'all'
        ? assetsTotal.value
        : listFilter.value === 'pending'
          ? assetsPending.value
          : assetsScanned.value
    const { items, totalCount } = await listOfflineAssetScans({
      ...filters,
      listFilter: listFilter.value,
      limit: TO_CHECK_PAGE_SIZE,
      offset: assetsOffset.value,
      skipTotalCount: true,
      knownTotal,
    })
    if (loadId !== listLoadId) return
    const mapped = items.map(mapOfflineItem)
    toCheckItems.value.push(...mapped)
    assetsOffset.value += mapped.length
    assetsHasMore.value = assetsOffset.value < totalCount
  } catch (err) {
    if (loadId !== listLoadId) return
    toast.add({
      severity: 'warn',
      summary: readApiFailure(err) || t('auth.invalid'),
      life: 2500,
      closable: false,
    })
  } finally {
    if (loadId === listLoadId) loadingMoreAssets.value = false
  }
}

function selectListFilter(value: OfflineScanListFilter) {
  if (filterDisabled.value) return
  listFilter.value = value
  void loadToCheckAssets(true)
}

function onTableScroll() {
  const el = tableScrollEl
  if (!el || loadingMoreAssets.value || loadingAssets.value || !assetsHasMore.value) return
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 80) {
    void loadToCheckAssets(false)
  }
}

function unbindTableScroll() {
  if (!tableScrollEl) return
  tableScrollEl.removeEventListener('scroll', onTableScroll)
  tableScrollEl = null
}

function bindTableScroll() {
  const next = tableWrapRef.value?.querySelector(
    '.p-datatable-table-container',
  ) as HTMLElement | null
  if (!next || next === tableScrollEl) return
  unbindTableScroll()
  tableScrollEl = next
  tableScrollEl.addEventListener('scroll', onTableScroll, { passive: true })
}

onMounted(() => {
  void nextTick(bindTableScroll)
  void refreshUnknownBadgeCount()
  void refreshPendingSyncCount()
  onPositionHub(POSITION_HUB_PUSH_EVENT, onPositionHubPush)
  offPositionHubResync = onPositionHubResync(handlePositionHubResync)
  bindAppResume()
  void syncPositionHubFromAppliedFilter()
})

onUnmounted(() => {
  unbindTableScroll()
  void closeLiveScanOverlay()
  offPositionHub(POSITION_HUB_PUSH_EVENT, onPositionHubPush)
  offPositionHubResync?.()
  offPositionHubResync = null
  void unbindAppResume()
  void stopPositionHub()
})

watch(online, (isOnline) => {
  // Offline: keep desiredGroup — hub resumeSync will re-join. Do not stop().
  if (!isOnline) return
  void syncPositionHubFromAppliedFilter()
})

watch([toCheckItems, loadingAssets, listFilter], () => {
  void nextTick(bindTableScroll)
})

watch(syncPhase, (phase) => {
  if (phase !== 'finished') return
  void refreshPendingSyncCount()
  void refreshUnknownBadgeCount()
  void refreshAssetCounts()
  // After offline commands uploaded: merge BE list (safe) then show from SQLite.
  if (online.value && position.value?.trim()) {
    runPositionBaseListResync('sync-finished')
    return
  }
  if (currentScanFilters()) void loadToCheckAssets(true)
})

function syncPositionOverlayWidth() {
  const el = document.querySelector('.position-select') as HTMLElement | null
  if (!el) return
  const width = `${Math.round(el.getBoundingClientRect().width)}px`
  positionOverlayStyle.value = { width, minWidth: width, maxWidth: width }
}

function syncOrganizationOverlayWidth() {
  const el = document.querySelector('.organization-select') as HTMLElement | null
  if (!el) return
  const width = `${Math.round(el.getBoundingClientRect().width)}px`
  organizationOverlayStyle.value = { width, minWidth: width, maxWidth: width }
}

type LocationFilterSelect = 'unit' | 'organization' | 'position'

function prepareLocationSelectOptions() {
  if (!draftWarehouse.value) return false
  const progress = cachedScanProgress(draftWarehouse.value)
  if (!progress) return false
  applyVisibleLocationOptions(progress)
  return true
}

function clearOpenedLocationOptions(kind: LocationFilterSelect) {
  if (kind === 'unit') responsibleUnitOptions.value = []
  else if (kind === 'organization') organizationOptions.value = []
  else positionOptions.value = []
}

function refreshLocationSelectOnOpen(kind: LocationFilterSelect) {
  clearOpenedLocationOptions(kind)
  if (!draftWarehouse.value) return
  if (prepareLocationSelectOptions()) return
  void loadLocationFilters(draftWarehouse.value)
}

function onWarehouseShow() {
  warehouseOptions.value = []
  void loadWarehouses()
}

function onPositionShow() {
  syncPositionOverlayWidth()
  refreshLocationSelectOnOpen('position')
}

function onOrganizationShow() {
  syncOrganizationOverlayWidth()
  refreshLocationSelectOnOpen('organization')
}

function assignDraftLocation() {
  suppressDraftFilterWatch += 1
  draftWarehouse.value = warehouse.value
  draftPosition.value = position.value
  draftOrganization.value = organization.value
  draftResponsibleUnit.value = responsibleUnit.value
  suppressDraftFilterWatch -= 1
}

async function openLocationDialog() {
  assignDraftLocation()
  locationDialogOpen.value = true
  await loadWarehouses()
  if (draftWarehouse.value) {
    await Promise.all([loadLocationFilters(draftWarehouse.value), loadResponsibleUnits()])
  }
}

async function restoreLocationDraftFromApplied() {
  assignDraftLocation()
  if (warehouse.value) {
    const progress = cachedScanProgress(warehouse.value)
    if (progress) applyVisibleLocationOptions(progress)
    else await loadLocationFilters(warehouse.value)
    await loadResponsibleUnits()
  } else {
    positionOptions.value = []
  }
}

async function closeLocationDialog() {
  locationDialogOpen.value = false
  await restoreLocationDraftFromApplied()
}

function clearAllLocationFilters() {
  draftWarehouse.value = null
  draftPosition.value = null
  draftOrganization.value = null
  draftResponsibleUnit.value = null
  positionOptions.value = []
  organizationOptions.value = []
  // Apply clear immediately so the list resets, but keep the dialog open for new picks.
  warehouse.value = null
  position.value = null
  positionLabel.value = null
  organization.value = null
  organizationLabel.value = null
  responsibleUnit.value = null
  unknownBadgeCount.value = 0
  listFilter.value = 'all'
  invalidateScanProgressCache()
  void syncPositionHubFromAppliedFilter()
  void loadToCheckAssets(true)
}

/** Only position Apply requires online getbaselist → replace SQLite scope. */
function draftNeedsBaseListFetch(): boolean {
  return Boolean(draftPosition.value?.trim())
}

function parseBaseListRows(data: unknown): ViewAssetInfoScanResult[] {
  if (Array.isArray(data)) return data as ViewAssetInfoScanResult[]
  if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)) {
    return (data as { items: ViewAssetInfoScanResult[] }).items
  }
  return []
}

async function fetchAndMergeBaseListForAppliedFilters(): Promise<void> {
  const cycleId = session.value?.cycleId
  const fid = session.value?.factoryId
  const wPositionId = position.value ? Number(position.value) : NaN
  if (cycleId === undefined || fid === undefined || !Number.isFinite(wPositionId)) {
    throw new Error(t('scan.baseListLoadError'))
  }

  const params: AssetQueryResultRequest = {
    cycleId,
    factoryId: fid,
    wPositionId,
  }
  const warehouseId = warehouse.value ? Number(warehouse.value) : NaN
  if (Number.isFinite(warehouseId)) params.warehouseId = warehouseId
  const orgName = organization.value?.trim()
  if (orgName) params.name = orgName
  // Do not send responsibleUnit. The table filters that locally, and sending it
  // would replace this position in SQLite with only the chosen unit.

  // Full list in one shot — do not send page/pageSize (BE may return 20k+).
  const res = await getAssetInfoScanBaseList(params)
  if (res.success === false) {
    throw new Error(res.message || t('scan.baseListLoadError'))
  }
  const rows = parseBaseListRows(res.data)

  // Replace SQLite scope for this position so UI matches BE (not stale dump union).
  await deleteOfflineAssetScansByLocation({
    cycleId,
    factoryId: fid,
    wPositionId,
    ...(Number.isFinite(warehouseId) ? { warehouseId } : {}),
  })

  const MERGE_CHUNK = 1000
  for (let i = 0; i < rows.length; i += MERGE_CHUNK) {
    await mergeAssetScanPageFromServer(cycleId, rows.slice(i, i + MERGE_CHUNK), {
      takeServerLocal: true,
    })
  }
  invalidateScanProgressCache()
}

async function applyLocation() {
  if (!canApplyLocation.value || applyingLocation.value) return

  // Online: getbaselist replaces SQLite scope. Offline: list from catalog already downloaded.
  const needsBaseList = !draftLocationEmpty.value && draftNeedsBaseListFetch()

  applyingLocation.value = true
  // Show table loading (not filter selects) before closing dialog / SQLite work.
  loadingAssets.value = true
  toCheckItems.value = []
  await nextTick()
  try {
    if (draftLocationEmpty.value) {
      warehouse.value = null
      position.value = null
      positionLabel.value = null
      organization.value = null
      organizationLabel.value = null
      responsibleUnit.value = null
      locationDialogOpen.value = false
      unknownBadgeCount.value = 0
      listFilter.value = 'all'
      await nextTick()
      void syncPositionHubFromAppliedFilter()
      await loadToCheckAssets(true)
      return
    }

    warehouse.value = draftWarehouse.value
    position.value = draftPosition.value
    // Capture the name now: positionOptions may be filtered / reloaded after applying.
    positionLabel.value = draftPosition.value
      ? (positionOptions.value.find((item) => item.value === draftPosition.value)?.label ?? null)
      : null
    organization.value = draftOrganization.value
    organizationLabel.value = draftOrganization.value
      ? (organizationOptions.value.find((item) => item.value === draftOrganization.value)?.label ?? null)
      : null
    responsibleUnit.value = draftResponsibleUnit.value
    locationDialogOpen.value = false
    listFilter.value = 'all'
    // Close dialog, let the table loading overlay paint, then query.
    await nextTick()
    void syncPositionHubFromAppliedFilter()

    if (needsBaseList && online.value) {
      try {
        await fetchAndMergeBaseListForAppliedFilters()
      } catch (err) {
        toast.add({
          severity: 'warn',
          summary: readApiFailure(err) || t('scan.baseListLoadError'),
          life: 3000,
          closable: false,
        })
      }
    }

    await loadToCheckAssets(true)
    void refreshUnknownBadgeCount()
  } finally {
    applyingLocation.value = false
  }
}

function progressIsComplete(row?: { total: number; scanned: number }) {
  return !!row && row.total > 0 && row.total === row.scanned
}

function foldKey(value: string) {
  return value.trim().toLocaleLowerCase()
}

function bucketPositionId(bucket: OfflineAssetProgressBucket): number | null {
  const id = Number(bucket.wPositionId)
  return Number.isFinite(id) ? id : null
}

function addProgressCount(
  map: Map<number, ProgressCount>,
  id: number,
  bucket: OfflineAssetProgressBucket,
) {
  const row = map.get(id)
  if (row) {
    row.total += bucket.total
    row.scanned += bucket.scanned
    return
  }
  map.set(id, { total: bucket.total, scanned: bucket.scanned })
}

function orgNamesByFold(orgKeys: Map<string, Set<string>>) {
  const byFold = new Map<string, string[]>()
  for (const [orgName, keys] of orgKeys) {
    const folds = new Set<string>([foldKey(orgName)])
    for (const key of keys) folds.add(foldKey(key))
    for (const fold of folds) {
      if (!fold) continue
      const list = byFold.get(fold)
      if (list) {
        if (!list.includes(orgName)) list.push(orgName)
      } else {
        byFold.set(fold, [orgName])
      }
    }
  }
  return byFold
}

function buildTickIndex(progress: ScanProgressCache, unit: string): TickIndex {
  const unitFold = unit ? foldKey(unit) : ''
  const orgsByFold = orgNamesByFold(progress.orgKeys)
  const positionCounts = new Map<number, ProgressCount>()
  const positionCountsByOrg = new Map<string, Map<number, ProgressCount>>()
  const orgChildren = new Map<string, Set<number>>()
  const orderCodes = new Set<string>()
  const positionCountsByOrderFold = new Map<string, Map<number, ProgressCount>>()
  const unmatchedOrdersByPosition = new Map<number, Map<string, string>>()
  const unmatchedOrders = new Map<string, string>()

  for (const bucket of progress.buckets) {
    if (unitFold && foldKey(bucket.responsibleUnit) !== unitFold) continue
    const orderCode = bucket.orderCode.trim()
    const orderFold = orderCode ? foldKey(orderCode) : ''
    if (orderFold) orderCodes.add(orderFold)
    if (bucket.total <= 0) continue
    const positionId = bucketPositionId(bucket)
    if (positionId == null || !progress.positionIds.has(positionId)) continue
    addProgressCount(positionCounts, positionId, bucket)
    if (orderFold) {
      let byOrder = positionCountsByOrderFold.get(orderFold)
      if (!byOrder) {
        byOrder = new Map()
        positionCountsByOrderFold.set(orderFold, byOrder)
      }
      addProgressCount(byOrder, positionId, bucket)
    }
    const orgNames = orderFold ? orgsByFold.get(orderFold) : undefined
    if (!orgNames) {
      if (orderFold) {
        if (!unmatchedOrders.has(orderFold)) unmatchedOrders.set(orderFold, orderCode)
        let byFold = unmatchedOrdersByPosition.get(positionId)
        if (!byFold) {
          byFold = new Map()
          unmatchedOrdersByPosition.set(positionId, byFold)
        }
        if (!byFold.has(orderFold)) byFold.set(orderFold, orderCode)
      }
      continue
    }
    for (const orgName of orgNames) {
      let byPosition = positionCountsByOrg.get(orgName)
      if (!byPosition) {
        byPosition = new Map()
        positionCountsByOrg.set(orgName, byPosition)
      }
      addProgressCount(byPosition, positionId, bucket)
      let children = orgChildren.get(orgName)
      if (!children) {
        children = new Set()
        orgChildren.set(orgName, children)
      }
      children.add(positionId)
    }
  }

  const orgComplete = new Map<string, boolean>()
  for (const [orgName, children] of orgChildren) {
    const byPosition = positionCountsByOrg.get(orgName)
    let complete = children.size > 0
    for (const id of children) {
      if (!progressIsComplete(byPosition?.get(id))) {
        complete = false
        break
      }
    }
    orgComplete.set(orgName, complete)
  }

  return {
    progressKey: progress.key,
    unit,
    positionCounts,
    positionCountsByOrg,
    orgChildren,
    orgComplete,
    orderCodes,
    positionCountsByOrderFold,
    unmatchedOrdersByPosition,
    unmatchedOrders,
  }
}

function tickIndexFor(progress: ScanProgressCache) {
  const unit = draftResponsibleUnit.value?.trim() || ''
  if (tickIndex && tickIndex.progressKey === progress.key && tickIndex.unit === unit) return tickIndex
  tickIndex = buildTickIndex(progress, unit)
  return tickIndex
}

function currentLocationOptionsKey(progressKey: string) {
  return [
    draftWarehouse.value ?? '',
    draftResponsibleUnit.value?.trim() ?? '',
    draftOrganization.value?.trim() ?? '',
    draftPosition.value?.trim() ?? '',
    progressKey,
  ].join('|')
}

function sameLocationOptions(
  current: { label: string; value: string; complete: boolean }[],
  next: { label: string; value: string; complete: boolean }[],
) {
  if (current.length !== next.length) return false
  for (let i = 0; i < current.length; i += 1) {
    const left = current[i]
    const right = next[i]
    if (!left || !right) return false
    if (left.value !== right.value || left.label !== right.label || left.complete !== right.complete) {
      return false
    }
  }
  return true
}

function positionCountForOrg(
  index: TickIndex,
  orgName: string,
  positionId: number,
  catalog?: OrgCatalogItem,
) {
  const fromCatalog = index.positionCountsByOrg.get(orgName)?.get(positionId)
  if (fromCatalog && fromCatalog.total > 0) return fromCatalog
  const folds = [foldKey(orgName)]
  if (catalog?.name) folds.push(foldKey(catalog.name))
  if (catalog?.code) folds.push(foldKey(catalog.code))
  for (const fold of folds) {
    const row = index.positionCountsByOrderFold.get(fold)?.get(positionId)
    if (row && row.total > 0) return row
  }
  return undefined
}

function appendUnmatchedOrders(
  organizations: { label: string; value: string; complete: boolean }[],
  source: Iterable<[string, string]>,
) {
  const listed = new Set(organizations.map((item) => foldKey(item.value)))
  for (const [fold, label] of source) {
    if (listed.has(fold)) continue
    organizations.push({ label, value: label, complete: false })
    listed.add(fold)
  }
}

function orgListedForUnit(item: OrgCatalogItem, orderCodes: Set<string>) {
  const name = item.name ? foldKey(item.name) : ''
  const code = item.code ? foldKey(item.code) : ''
  return (name !== '' && orderCodes.has(name)) || (code !== '' && orderCodes.has(code))
}

function bucketMatchesUnit(bucket: OfflineAssetProgressBucket, unitFold: string) {
  if (!unitFold) return true
  return foldKey(bucket.responsibleUnit) === unitFold
}

function orgFoldsForSelection(progress: ScanProgressCache, orgName: string) {
  if (!orgName) return null
  const folds = new Set<string>([foldKey(orgName)])
  const catalog = progress.organizationCatalog.find((item) => item.value === orgName)
  if (catalog?.name) folds.add(foldKey(catalog.name))
  if (catalog?.code) folds.add(foldKey(catalog.code))
  return folds
}

function bucketMatchesOrg(bucket: OfflineAssetProgressBucket, folds: Set<string> | null) {
  if (!folds) return true
  const orderCode = bucket.orderCode.trim()
  if (!orderCode) return false
  return folds.has(foldKey(orderCode))
}

function bucketMatchesPosition(bucket: OfflineAssetProgressBucket, positionId: number | null) {
  if (positionId == null) return true
  return bucketPositionId(bucket) === positionId
}

function bucketsWithData(progress: ScanProgressCache) {
  return progress.buckets.filter((bucket) => {
    if (bucket.total <= 0) return false
    const id = bucketPositionId(bucket)
    return id != null && progress.positionIds.has(id)
  })
}

function applyVisibleLocationOptions(progress: ScanProgressCache) {
  const rows = bucketsWithData(progress)

  const publish = () => {
    const unit = draftResponsibleUnit.value?.trim() || ''
    const unitFold = unit ? foldKey(unit) : ''
    const orgName = draftOrganization.value?.trim() || ''
    const orgFolds = orgFoldsForSelection(progress, orgName)
    const positionNumber = Number(draftPosition.value)
    const selectedPosition =
      draftPosition.value && Number.isFinite(positionNumber) ? positionNumber : null

    const positionCounts = new Map<number, ProgressCount>()
    for (const bucket of rows) {
      if (!bucketMatchesUnit(bucket, unitFold) || !bucketMatchesOrg(bucket, orgFolds)) continue
      const id = bucketPositionId(bucket)
      if (id == null) continue
      addProgressCount(positionCounts, id, bucket)
    }
    const positions: { label: string; value: string; complete: boolean }[] = []
    for (const item of progress.positionCatalog) {
      const id = Number(item.value)
      const counts = positionCounts.get(id)
      if (!counts || counts.total <= 0) continue
      positions.push({
        label: item.label,
        value: item.value,
        complete: progressIsComplete(counts),
      })
    }

    const orderAgg = new Map<string, { label: string; total: number; scanned: number }>()
    for (const bucket of rows) {
      if (!bucketMatchesUnit(bucket, unitFold) || !bucketMatchesPosition(bucket, selectedPosition)) {
        continue
      }
      const orderCode = bucket.orderCode.trim()
      if (!orderCode) continue
      const fold = foldKey(orderCode)
      const row = orderAgg.get(fold)
      if (row) {
        row.total += bucket.total
        row.scanned += bucket.scanned
      } else {
        orderAgg.set(fold, { label: orderCode, total: bucket.total, scanned: bucket.scanned })
      }
    }
    const organizations: { label: string; value: string; complete: boolean }[] = []
    const listedFolds = new Set<string>()
    for (const item of progress.organizationCatalog) {
      const nameFold = item.name ? foldKey(item.name) : ''
      const codeFold = item.code ? foldKey(item.code) : ''
      const hit =
        (nameFold ? orderAgg.get(nameFold) : undefined) || (codeFold ? orderAgg.get(codeFold) : undefined)
      if (!hit || hit.total <= 0) continue
      organizations.push({
        label: item.label,
        value: item.value,
        complete: progressIsComplete(hit),
      })
      if (nameFold) listedFolds.add(nameFold)
      if (codeFold) listedFolds.add(codeFold)
      listedFolds.add(foldKey(item.value))
    }
    for (const [fold, agg] of orderAgg) {
      if (listedFolds.has(fold) || agg.total <= 0) continue
      organizations.push({
        label: agg.label,
        value: agg.label,
        complete: progressIsComplete(agg),
      })
      listedFolds.add(fold)
    }

    const unitLabels = new Map<string, string>()
    for (const bucket of progress.buckets) {
      if (!bucketMatchesOrg(bucket, orgFolds) || !bucketMatchesPosition(bucket, selectedPosition)) {
        continue
      }
      const name = bucket.responsibleUnit.trim()
      if (!name) continue
      const fold = foldKey(name)
      if (!unitLabels.has(fold)) unitLabels.set(fold, name)
    }
    const responsibleUnits = [...unitLabels.values()]
      .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'accent' }))
      .map((name) => ({ label: name, value: name }))

    if (!sameLocationOptions(positionOptions.value, positions)) positionOptions.value = positions
    if (!sameLocationOptions(organizationOptions.value, organizations)) {
      organizationOptions.value = organizations
    }
    if (
      responsibleUnitOptions.value.length !== responsibleUnits.length ||
      responsibleUnitOptions.value.some((item, index) => item.value !== responsibleUnits[index]?.value)
    ) {
      responsibleUnitOptions.value = responsibleUnits
    }
  }

  publish()
  locationOptionsKey = currentLocationOptionsKey(progress.key)
}

function refilterLocationOptions() {
  const warehouseId = draftWarehouse.value
  if (!warehouseId) {
    positionOptions.value = []
    organizationOptions.value = []
    draftPosition.value = null
    locationOptionsKey = null
    return
  }
  const progress = cachedScanProgress(warehouseId)
  if (!progress) {
    void loadLocationFilters(warehouseId)
    return
  }
  applyVisibleLocationOptions(progress)
}

async function loadLocationFilters(warehouseId: string) {
  const loadId = ++locationFilterLoadId
  loadingPositions.value = true
  loadingOrganizations.value = true
  try {
    const progress = await ensureScanProgress(warehouseId)
    if (loadId !== locationFilterLoadId) return
    if (!progress) {
      positionOptions.value = []
      organizationOptions.value = []
      locationOptionsKey = null
      return
    }
    applyVisibleLocationOptions(progress)
  } catch (err) {
    if (loadId !== locationFilterLoadId) return
    positionOptions.value = []
    organizationOptions.value = []
    locationOptionsKey = null
    toast.add({
      severity: 'warn',
      summary: readApiFailure(err) || t('auth.invalid'),
      life: 2500,
      closable: false,
    })
  } finally {
    if (loadId === locationFilterLoadId) {
      loadingPositions.value = false
      loadingOrganizations.value = false
    }
  }
}

function loadResponsibleUnits() {
  if (!draftWarehouse.value) {
    responsibleUnitOptions.value = []
    return
  }
  if (prepareLocationSelectOptions()) return
  responsibleUnitOptions.value = []
  void loadLocationFilters(draftWarehouse.value)
}

const canScan = computed(
  () =>
    Boolean(warehouse.value) &&
    Boolean(position.value || organization.value || responsibleUnit.value) &&
    assetsTotal.value > 0,
)

/** Scanning needs a concrete applied position; organization / responsibleUnit alone only filter the list. */
const canScanItems = computed(() => canScan.value && Boolean(position.value))

/** One scan-row action at a time: QR, photo, save, sync, or an open scan dialog. */
const scanActionBusy = computed(
  () =>
    checking.value ||
    capturingEvidence.value ||
    savingCode.value ||
    syncBusy.value ||
    liveScanOpen.value ||
    manualDialogOpen.value ||
    resultOpen.value,
)

watch([warehouse, position, organization, responsibleUnit, canScan], () => {
  void refreshUnknownBadgeCount()
})

watch(syncPhase, (next, prev) => {
  if (next === 'finished' || (prev === 'running' && next !== 'running')) {
    void refreshPendingSyncCount()
  }
})

const resultTitle = computed(() => {
  if (resultAwaitingMultiPick.value) return t('scan.pickCorrectLocation')
  if (resultAwaitingPositionPick.value) return t('scan.pickCorrectLocation')
  if (resultStatus.value === 'duplicate') return t('scan.resultDuplicate')
  if (resultStatus.value === 'notFound') return t('scan.resultNotFound')
  if (resultStatus.value === 'wrongWposition') return t('scan.resultWrongWposition')
  return t('scan.resultSuccess')
})

const resultWrongPicked = computed(() => Boolean(resultWrongPickId.value))

const resultDialogStatusClass = computed(() => {
  if (resultAwaitingMultiPick.value) return 'scan-result-multiPick'
  // Same-factory miss / wrong Select awaiting: shared light-gray multiPick dialog.
  if (resultAwaitingPositionPick.value) return 'scan-result-multiPick'
  if (resultStatus.value === 'wrongWposition' && !resultWrongPicked.value) {
    return 'scan-result-multiPick'
  }
  // After pick (multi or wrong): WrongWposition → sea-blue; Success/Exist → green/yellow.
  if (resultWrongPicked.value && resultStatus.value === 'wrongWposition') {
    return 'scan-result-wrongPending'
  }
  if (resultMultiLocationPick.value && resultWrongPicked.value) {
    return `scan-result-${resultStatus.value}`
  }
  if (resultFromPositionPick.value && resultWrongPicked.value) return 'scan-result-wrongPending'
  return `scan-result-${resultStatus.value}`
})

const resultValueClass = computed(() => {
  if (resultAwaitingMultiPick.value) return 'scan-status-multiPick'
  if (resultAwaitingPositionPick.value) return 'scan-status-multiPick'
  if (resultStatus.value === 'wrongWposition' && !resultWrongPicked.value) {
    return 'scan-status-multiPick'
  }
  if (resultWrongPicked.value && resultStatus.value === 'wrongWposition') {
    return 'scan-status-wrongPending'
  }
  if (resultMultiLocationPick.value && resultWrongPicked.value) {
    return `scan-status-${resultStatus.value}`
  }
  if (resultFromPositionPick.value && resultWrongPicked.value) return 'scan-status-wrongPending'
  return `scan-status-${resultStatus.value}`
})

const showPositionPickSelect = computed(
  () =>
    resultAwaitingMultiPick.value ||
    resultMultiLocationPick.value ||
    resultAwaitingPositionPick.value ||
    resultFromPositionPick.value ||
    resultStatus.value === 'wrongWposition',
)

const showResultDetails = computed(() => {
  if (resultAwaitingMultiPick.value || resultAwaitingPositionPick.value) return false
  if (resultMultiLocationPick.value) return resultWrongPicked.value
  if (resultFromPositionPick.value) return resultWrongPicked.value
  if (resultStatus.value === 'wrongWposition') return resultWrongPicked.value
  return true
})

const showResultOrigin = computed(
  () =>
    resultWrongPicked.value &&
    !resultAwaitingPositionPick.value &&
    !resultAwaitingMultiPick.value &&
    (resultFromPositionPick.value || resultStatus.value === 'wrongWposition'),
)

const showResultCancel = computed(
  () =>
    Boolean(resultSticker.value) &&
    (resultStatus.value === 'duplicate' || resultStatus.value === 'wrongWposition'),
)

const canConfirmResult = computed(() => {
  if (resultAwaitingMultiPick.value || resultAwaitingPositionPick.value) return false
  if (resultMultiLocationPick.value) return resultWrongPicked.value
  if (resultFromPositionPick.value || resultStatus.value === 'wrongWposition') {
    return resultWrongPicked.value
  }
  return true
})

function parseQty(qty: string) {
  const [count = '0', expect = '1'] = qty.split('/')
  return {
    count: Number(count) || 0,
    expect: Number(expect) || 1,
  }
}

function toCheckRowClass(data: ScanTableRow) {
  if (listFilter.value === 'pending') return undefined
  if (data.status === 'pending') return undefined
  return `scan-row-${data.status}`
}

async function lookupScanMatches(code: string): Promise<ScanTableRow[]> {
  const cycleId = session.value?.cycleId
  if (cycleId === undefined) return []
  const rows = await lookupOfflineAssetScansByVatNo(cycleId, code)
  return rows.map(mapOfflineItem)
}

function applyLocalScanProgress(
  row: ScanTableRow,
  status: OfflineLocalScanStatus,
  qty: string,
  scanBy?: string | null,
) {
  const existing = {
    isComplete: row.asset?.isComplete ?? null,
    isSuccess: row.asset?.isSuccess ?? null,
    isWarning: row.asset?.isWarning ?? null,
    isError: row.asset?.isError ?? null,
  }
  const merged = mergeScanFlags(existing, status)
  const effective = (statusFromScanFlags(merged) ?? status) as ScanRowStatus
  const nextScanBy =
    (status === 'success' || status === 'duplicate') && scanBy?.trim()
      ? scanBy.trim()
      : row.asset?.scanBy
  row.status = effective
  row.qty = qty
  row.asset = {
    ...(row.asset ?? {}),
    isComplete: merged.isComplete,
    isSuccess: merged.isSuccess,
    isWarning: merged.isWarning,
    isError: merged.isError,
    scanBy: nextScanBy,
  }
  return effective
}

async function persistLocalProgress(
  matches: ScanTableRow[],
  status: OfflineLocalScanStatus,
  count: number,
) {
  const ids = matches.map((row) => row.id).filter((id): id is string => Boolean(id))
  const scanBy = session.value?.userId?.trim() || null
  await updateOfflineAssetScanProgress(ids, status, count, { scanBy })
  invalidateScanProgressCache()
  if (locationDialogOpen.value && draftWarehouse.value) {
    void loadLocationFilters(draftWarehouse.value)
  }

  const primary = matches[0]
  const sticker = primary?.sticker
  if (!sticker) {
    await refreshAssetCounts()
    return
  }

  const expect = parseQty(primary.qty ?? '0/1').expect
  const qty = formatQty(count, expect)
  let effective: ScanRowStatus = status as ScanRowStatus

  const idSet = new Set(ids)
  for (const match of matches) {
    effective = applyLocalScanProgress(match, status, qty, scanBy)
  }
  for (const row of toCheckItems.value) {
    if (!row.id || !idSet.has(row.id)) continue
    effective = applyLocalScanProgress(row, status, qty, scanBy)
  }

  if (listFilter.value === 'pending' && effective !== 'pending') {
    toCheckItems.value = toCheckItems.value.filter((row) => !row.id || !idSet.has(row.id))
  } else if (listFilter.value === 'scanned' && effective === 'pending') {
    toCheckItems.value = toCheckItems.value.filter((row) => !row.id || !idSet.has(row.id))
  }

  await refreshAssetCounts()
}

function rowFactoryId(row: ScanTableRow): number | undefined {
  return row.factoryId ?? row.asset?.factoryId ?? undefined
}

function rowWarehouseId(row: ScanTableRow): number | undefined {
  return row.warehouseId ?? row.asset?.warehouseId ?? undefined
}

/** Selected warehouse + position required; org/unit if selected — all AND. */
async function locationMatches(row: ScanTableRow): Promise<boolean> {
  const selectedWarehouseId = warehouse.value ? Number(warehouse.value) : NaN
  if (Number.isNaN(selectedWarehouseId)) return false
  if (rowWarehouseId(row) !== selectedWarehouseId) return false

  const selectedPositionId = position.value ? Number(position.value) : NaN
  if (Number.isNaN(selectedPositionId)) return false
  const assetPositionId = row.wPositionId ?? row.asset?.wPositionId
  if (assetPositionId == null || assetPositionId !== selectedPositionId) return false

  const orgName = organization.value?.trim()
  if (orgName) {
    const sessionFactoryId = session.value?.factoryId
    if (sessionFactoryId == null) return false
    const owns = await organizationOwnsOrderCode(
      sessionFactoryId,
      orgName,
      row.orderCode || row.asset?.orderCode,
    )
    if (!owns) return false
  }

  const unitName = responsibleUnit.value?.trim()
  if (unitName) {
    const rowUnit = (row.asset?.responsibleUnit ?? '').trim()
    if (rowUnit.localeCompare(unitName, undefined, { sensitivity: 'accent' }) !== 0) return false
  }

  return true
}

function pickWrongPositionPrimary(sameFactory: ScanTableRow[]): ScanTableRow {
  const selectedWarehouseId = warehouse.value ? Number(warehouse.value) : NaN
  if (!Number.isNaN(selectedWarehouseId)) {
    const nearWarehouse = sameFactory.find((row) => rowWarehouseId(row) === selectedWarehouseId)
    if (nearWarehouse) return nearWarehouse
  }
  return sameFactory[0]
}

interface ClassifyOutcome {
  scanResult: AiScanResultCode
  primary: ScanTableRow | null
  persistMatches: ScanTableRow[]
  /** Same-factory miss: open Select; API always WrongWposition after pick. */
  needsPositionPick?: boolean
  /** Hit filter + elsewhere: gray Select; after pick Success/Exist or WrongWposition. */
  needsMultiLocationPick?: boolean
}

/**
 * Full-list vatNo classify (both factories):
 * A NotFound |
 * B hit filter + no elsewhere in cycle → Success/Exist direct |
 * B2 hit filter + elsewhere in cycle (any factory) → gray Select |
 * C no hit + sameFactory → red Select (needsPositionPick) |
 * D other-factory only → WrongWposition.
 */
async function classifyScanResult(matches: ScanTableRow[]): Promise<ClassifyOutcome> {
  if (!matches.length) {
    return { scanResult: 'NotFound', primary: null, persistMatches: [] }
  }

  const sessionFactoryId = session.value?.factoryId
  const sameFactory = matches.filter((row) => rowFactoryId(row) === sessionFactoryId)
  const otherFactory = matches.filter((row) => rowFactoryId(row) !== sessionFactoryId)

  if (sameFactory.length) {
    const locationHits: ScanTableRow[] = []
    for (const row of matches) {
      if (await locationMatches(row)) locationHits.push(row)
    }
    // Elsewhere = any cycle row for this vatNo that does not match current filters
    // (including other factories), not only same-factory rows.
    const hasElsewhere = matches.length > locationHits.length

    if (locationHits.length) {
      const primary = locationHits[0]
      const scanResult = classifyCorrectLocationScan({
        isComplete: primary.asset?.isComplete,
        isSuccess: primary.asset?.isSuccess,
        isWarning: primary.asset?.isWarning,
        isError: primary.asset?.isError,
      })
      if (hasElsewhere) {
        return {
          scanResult,
          primary,
          persistMatches: matches,
          needsMultiLocationPick: true,
        }
      }
      return {
        scanResult,
        primary,
        persistMatches: locationHits,
      }
    }

    // Wrong location: open Select; API always WrongWposition after pick.
    const primary = pickWrongPositionPrimary(sameFactory)
    return {
      scanResult: 'WrongWposition',
      primary,
      persistMatches: sameFactory,
      needsPositionPick: true,
    }
  }

  if (otherFactory.length) {
    const primary = otherFactory[0]
    return { scanResult: 'WrongWposition', primary, persistMatches: [primary] }
  }

  return { scanResult: 'NotFound', primary: null, persistMatches: [] }
}

function rowStatusFromScanResult(scanResult: AiScanResultCode): ResultStatus {
  if (scanResult === 'Success' || scanResult === 'Ok') return 'success'
  if (scanResult === 'Exist' || scanResult === 'Duplicate') return 'duplicate'
  if (scanResult === 'NotFound') return 'notFound'
  // Classify only emits WrongWposition for location/other-factory misses.
  return 'wrongWposition'
}

function warehouseLabelForId(id: number | null | undefined) {
  if (id == null) return ''
  return warehouseOptions.value.find((item) => item.value === String(id))?.label || String(id)
}

async function resolveFactoryLabel(factoryId: number | null | undefined, fallback?: string | null) {
  const fromAsset = fallback?.trim()
  if (fromAsset) return fromAsset
  if (factoryId == null) return ''
  try {
    return await getOfflineFactoryName(factoryId)
  } catch {
    return String(factoryId)
  }
}

async function resolveWarehouseLabel(
  warehouseId: number | null | undefined,
  factoryId?: number | null,
  fallback?: string | null,
) {
  const fromAsset = fallback?.trim()
  if (fromAsset) return fromAsset
  if (warehouseId == null) return ''
  const fromOptions = warehouseLabelForId(warehouseId)
  if (fromOptions && fromOptions !== String(warehouseId)) return fromOptions
  try {
    return await getOfflineWarehouseName(warehouseId, factoryId)
  } catch {
    return String(warehouseId)
  }
}

function assetIsComplete(row: ScanTableRow | null | undefined) {
  return row?.asset?.isComplete === true
}

function expectCountOf(row: ScanTableRow | null | undefined) {
  const fromAsset = row?.asset?.count
  if (fromAsset != null && fromAsset > 0) return fromAsset
  return parseQty(row?.qty ?? '0/1').expect || 1
}

const resultIsComplete = ref(false)

const editableResultQty = computed(() => {
  if (resultAwaitingMultiPick.value || resultAwaitingPositionPick.value) return false
  if (resultMultiLocationPick.value) {
    return (
      resultWrongPicked.value &&
      (resultStatus.value === 'duplicate' || resultStatus.value === 'wrongWposition')
    )
  }
  // After position pick: always enter scanCount (Dup or Wrong).
  if (resultFromPositionPick.value) return resultWrongPicked.value
  if (resultStatus.value === 'wrongWposition') return resultWrongPicked.value
  return resultIsComplete.value && resultStatus.value === 'duplicate'
})

const showResultSaveButton = computed(() => {
  if (resultAwaitingMultiPick.value || resultAwaitingPositionPick.value) return false
  if (resultMultiLocationPick.value) return resultWrongPicked.value
  if (resultStatus.value === 'success') return true
  return editableResultQty.value
})

function speakScanResult(status: ResultStatus) {
  if (
    status !== 'success' &&
    status !== 'duplicate' &&
    status !== 'wrongWposition' &&
    status !== 'notFound'
  ) {
    return
  }
  const text =
    status === 'duplicate'
      ? t('scan.speakResultDuplicate')
      : status === 'wrongWposition'
        ? t('scan.speakResultWrongWposition')
        : status === 'notFound'
          ? t('scan.speakResultNotFound')
          : t('scan.speakResultSuccess')
  void speakImportantText(text, ttsLangFromLocale(String(locale.value)))
}

function clearResultOriginFields() {
  resultOriginalFactory.value = ''
  resultOriginalWarehouse.value = ''
  resultOriginalPosition.value = ''
  resultOriginalOrg.value = ''
}

async function wrongOptionLabel(row: ScanTableRow) {
  const factoryId = row.factoryId ?? row.asset?.factoryId
  const fromAsset = row.asset?.tenantId?.trim() || ''
  const fromFactory =
    factoryId != null ? (await getOfflineFactoryTenantId(factoryId))?.trim() || '' : ''
  const tenantId = fromAsset || fromFactory
  const unit = (row.asset?.responsibleUnit ?? '').trim()
  const position = row.originalWposition?.trim() || row.asset?.wPosition?.trim() || ''
  return [tenantId, unit].filter(Boolean).join(' ') + ' - ' + `(${t('scan.bP')}: ${position})`
}

const currentWarehouseLabel = computed(() => optionLabel(warehouseOptions.value, warehouse.value))
const currentOrderCode = computed(() => {
  const saved = organizationLabel.value?.trim() || ''
  if (saved) return saved
  if (!organization.value) return ''
  return optionLabel(organizationOptions.value, organization.value)
})
const currentPositionLabel = computed(() => positionLabel.value?.trim() || '')

async function fillResultDetailsFromRow(status: ResultStatus, row: ScanTableRow) {
  const qty = parseQty(row.qty)
  const complete = assetIsComplete(row)
  const expect = expectCountOf(row) || 1
  // Per-position: local_scan_qty / API scanCount / row qty; else this row's count.
  const offline = row.asset as OfflineAssetScanItem | undefined
  const fromAsset = offline?.localScanQty ?? offline?.scanCount ?? null
  const savedScan =
    fromAsset != null && fromAsset > 0 ? fromAsset : qty.count > 0 ? qty.count : expect
  resultIsComplete.value = complete
  resultName.value = row.name
  // Placeholder + empty-save fallback (Exist & Wrong): empty input → resultScanMin.
  resultScanMin.value = savedScan
  resultCount.value =
    status === 'wrongWposition' || (complete && status === 'duplicate') ? null : savedScan
  resultExpect.value = expect
  resultOriginalFactory.value = await resolveFactoryLabel(
    row.factoryId ?? row.asset?.factoryId,
    row.asset?.factoryName,
  )
  resultOriginalWarehouse.value = await resolveWarehouseLabel(
    row.warehouseId ?? row.asset?.warehouseId,
    row.factoryId ?? row.asset?.factoryId,
    row.asset?.warehouseName,
  )
  resultOriginalPosition.value = row.originalWposition || row.asset?.wPosition?.trim() || ''
  resultOriginalOrg.value = row.orderCode || row.asset?.orderCode?.trim() || ''
}

async function loadWrongPositionOptions(vatNo: string) {
  const cycleId = session.value?.cycleId
  if (cycleId === undefined) return
  loadingWrongOptions.value = true
  try {
    const items = await lookupOfflineAssetScansByVatNo(cycleId, vatNo)
    const rows = items
      .map(mapOfflineItem)
      .filter((row): row is ScanTableRow & { id: string } => Boolean(row.id))
    resultWrongOptions.value = await Promise.all(
      rows.map(async (row) => ({
        label: await wrongOptionLabel(row),
        value: row.id,
        row,
      })),
    )
  } catch {
    resultWrongOptions.value = []
  } finally {
    loadingWrongOptions.value = false
  }
}

/** Each open reads every SQLite row for this vatNo in the cycle. */
async function onWrongPositionBeforeShow() {
  if (loadingWrongOptions.value) return
  const vatNo = resultLookupVat.value
  if (!vatNo) return
  await loadWrongPositionOptions(vatNo)
}

async function onWrongPositionPick(id: string | null) {
  resultWrongPickId.value = id
  if (!id) {
    if (resultMultiLocationPick.value) {
      resultAwaitingMultiPick.value = true
      resultFilterMatched.value = true
    } else if (resultFromPositionPick.value) {
      resultAwaitingPositionPick.value = true
    }
    resultName.value = ''
    resultIsComplete.value = false
    resultCount.value = null
    resultExpect.value = 1
    resultScanMin.value = 1
    clearResultOriginFields()
    return
  }
  const selected = resultWrongOptions.value.find((item) => item.value === id)
  if (!selected) return

  if (resultMultiLocationPick.value) {
    const matched = await locationMatches(selected.row)
    resultFilterMatched.value = matched
    resultAwaitingMultiPick.value = false
    if (!matched) {
      // Picked a place outside current filter → WrongWposition + sea-blue.
      const nextStatus: ResultStatus = 'wrongWposition'
      resultStatus.value = nextStatus
      await fillResultDetailsFromRow(nextStatus, selected.row)
      speakScanResult(nextStatus)
      return
    }
    const scanResult = classifyCorrectLocationScan({
      isComplete: selected.row.asset?.isComplete,
      isSuccess: selected.row.asset?.isSuccess,
      isWarning: selected.row.asset?.isWarning,
      isError: selected.row.asset?.isError,
    })
    const nextStatus = rowStatusFromScanResult(scanResult)
    resultStatus.value = nextStatus
    await fillResultDetailsFromRow(nextStatus, selected.row)
    speakScanResult(nextStatus)
    return
  }

  // Wrong-position Select: always WrongWposition for API; UI uses wrongPending (cyan).
  const nextStatus: ResultStatus = 'wrongWposition'
  resultStatus.value = nextStatus
  resultAwaitingPositionPick.value = false
  await fillResultDetailsFromRow(nextStatus, selected.row)
  speakScanResult(nextStatus)
}

async function openResult(
  status: ResultStatus,
  row: ScanTableRow,
  opts?: { needsPositionPick?: boolean; needsMultiLocationPick?: boolean; vatNo?: string },
) {
  const lookupVat = normalizeVatNo(opts?.vatNo || row.sticker)
  resultLookupVat.value = lookupVat
  resultSticker.value = row.sticker
  resultWrongPickId.value = null
  resultWrongOptions.value = []
  resultAwaitingPositionPick.value = false
  resultFromPositionPick.value = false
  resultMultiLocationPick.value = false
  resultAwaitingMultiPick.value = false
  resultFilterMatched.value = true

  if (opts?.needsMultiLocationPick) {
    resultMultiLocationPick.value = true
    resultAwaitingMultiPick.value = true
    resultStatus.value = status
    resultName.value = ''
    resultIsComplete.value = false
    resultCount.value = null
    resultExpect.value = 1
    resultScanMin.value = 1
    clearResultOriginFields()
    resultOpen.value = true
    void speakImportantText(
      t('scan.speakPickWrongPosition'),
      ttsLangFromLocale(String(locale.value)),
    )
    return
  }

  if (opts?.needsPositionPick) {
    resultFromPositionPick.value = true
    resultAwaitingPositionPick.value = true
    resultStatus.value = 'wrongWposition'
    resultName.value = ''
    resultIsComplete.value = false
    resultCount.value = null
    resultExpect.value = 1
    resultScanMin.value = 1
    clearResultOriginFields()
    resultOpen.value = true
    void speakImportantText(
      t('scan.speakPickWrongPosition'),
      ttsLangFromLocale(String(locale.value)),
    )
    return
  }

  resultStatus.value = status
  if (status === 'wrongWposition') {
    resultName.value = ''
    resultIsComplete.value = false
    resultCount.value = null
    resultExpect.value = 1
    resultScanMin.value = 1
    clearResultOriginFields()
    resultOpen.value = true
    void speakImportantText(
      t('scan.speakPickWrongPosition'),
      ttsLangFromLocale(String(locale.value)),
    )
    return
  }

  await fillResultDetailsFromRow(status, row)
  resultOpen.value = true
  speakScanResult(status)
}

async function openAreaSummary() {
  const params = unknownScanFiltersFromCurrent()
  if (!params || !canScan.value) return
  areaSummaryOpen.value = true
  loadingAreaSummary.value = true
  areaSummaryUnknownItems.value = []
  try {
    const [items, total] = await Promise.all([
      listOfflineUnknownScanCodes(params, AREA_SUMMARY_LIMIT),
      countOfflineUnknownScanCodes(params),
    ])
    areaSummaryUnknownItems.value = items
    unknownBadgeCount.value = total
  } catch {
    areaSummaryUnknownItems.value = []
  } finally {
    loadingAreaSummary.value = false
  }
}

function closeAreaSummary() {
  areaSummaryOpen.value = false
}

async function persistScan(value: string, kind: ScanResult['kind'], format: string) {
  const item: ScanResult = { value, format, kind, direction: direction.value }
  await remember(item)
  sessionItems.value.unshift(item)
}

function methodFromKind(kind: 'manual' | 'barcode'): string {
  return kind === 'manual' ? 'KeyInput' : 'Scan'
}

async function buildScanCommandPayload(
  row: ScanTableRow | null,
  scanResult: AiScanResultCode,
  scanCount: number,
  vatNo: string,
  method?: string | null,
): Promise<OfflineScanCommandPayload | null> {
  const scanBy = session.value?.userId?.trim() ?? ''
  const cycleId = session.value?.cycleId
  if (!scanBy || cycleId === undefined) return null

  const sessionFactoryId = session.value?.factoryId
  const asset = row?.asset
  const selectedFactoryId = asset?.factoryId ?? sessionFactoryId ?? 0
  const isWrong = scanResult === 'WrongWposition'
  const tenantId = isWrong
    ? asset?.tenantId?.trim() ||
    (selectedFactoryId ? await getOfflineFactoryTenantId(selectedFactoryId) : null)
    : sessionFactoryId != null
      ? await getOfflineFactoryTenantId(sessionFactoryId)
      : null
  const expectCount =
    asset?.count != null && asset.count > 0
      ? asset.count
      : parseQty(row?.qty ?? '0/1').expect || 1

  return {
    factoryId: isWrong ? selectedFactoryId : (asset?.factoryId ?? sessionFactoryId ?? 0),
    tenantId,
    warehouseId: asset?.warehouseId ?? (warehouse.value ? Number(warehouse.value) : 0),
    wPositionId: asset?.wPositionId ?? (position.value ? Number(position.value) : 0),
    wPosition: asset?.wPosition ?? null,
    vatNo: asset?.vatNo ?? vatNo,
    orderCode:
      asset?.orderCode?.trim() ||
      row?.orderCode?.trim() ||
      organization.value?.trim() ||
      null,
    materialName: asset?.materialName ?? row?.name ?? null,
    count: expectCount,
    cycleId,
    scanResult,
    scanCount,
    scanAt: formatVietnamDateTime(),
    scanBy,
    scanWPositionId: position.value ? Number(position.value) : null,
    scanWPosition: positionLabel.value,
    scanOrg: organization.value?.trim() || null,
    method: method ?? null,
  }
}

async function queueAndMaybeSubmit(
  row: ScanTableRow | null,
  scanResult: AiScanResultCode,
  scanCount: number,
  vatNo: string,
  method?: string | null,
): Promise<string | null> {
  const payload = await buildScanCommandPayload(row, scanResult, scanCount, vatNo, method)
  if (!payload) {
    toast.add({
      severity: 'warn',
      summary: t('user.needSession'),
      life: 2500,
      closable: false,
    })
    return null
  }
  void appendScanLiveLog(payload)
  const commandId = await enqueueScanCommand(payload)

  // Attach draft evidence (if any) before online upload so blob is available.
  let imageBlob: Blob | null = null
  const draft = pendingEvidence.value
  if (draft && draft.vatNo === vatNo.trim()) {
    try {
      imageBlob = await readBinaryFile(draft.path)
    } catch {
      imageBlob = null
    }
    await commitPendingEvidence(commandId)
  }

  void refreshPendingSyncCount()
  if (!online.value) return commandId

  try {
    if (scanResult === 'NotFound') {
      const res = await createScanFailLog({
        vatNo: payload.vatNo?.trim() || vatNo.trim(),
        cycleId: payload.cycleId,
        createdAt: payload.scanAt?.trim() || formatVietnamDateTime(),
        createdBy: payload.scanBy,
        scanWPositionId: payload.scanWPositionId,
        scanWPosition: payload.scanWPosition,
        scanOrg: payload.scanOrg,
        method: payload.method,
        image: imageBlob,
      })
      if (res.success === false) return commandId
      await deleteScanCommandsWithMedia([commandId])
      void refreshUnknownBadgeCount()
      void refreshPendingSyncCount()
      return commandId
    }
    const res = await createAiScanResult({
      ...payload,
      image: imageBlob,
    })
    if (res.success === false) return commandId
    await markScanCommandSynced(commandId)
    void refreshPendingSyncCount()
  } catch {
    // Offline-first: command stays pending for later sync.
  }
  return commandId
}

async function discardPendingEvidence() {
  const draft = pendingEvidence.value
  pendingEvidence.value = null
  if (draft?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(draft.previewUrl)
  await discardEvidenceFile(draft?.path)
}

async function commitPendingEvidence(commandId: string) {
  const draft = pendingEvidence.value
  if (!draft || !commandId) return
  await insertEvidenceMedia({
    id: draft.id,
    recordId: commandId,
    path: draft.path,
    mime: draft.mime,
    size: draft.size,
  })
  pendingEvidence.value = null
  if (draft.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(draft.previewUrl)
}

async function bindEvidenceIfMatching(commandId: string | null, vatNo: string) {
  const draft = pendingEvidence.value
  if (!commandId || !draft || draft.vatNo !== vatNo.trim()) return
  await commitPendingEvidence(commandId)
}

function toastNeedSession() {
  toast.add({
    severity: 'warn',
    summary: t('user.needSession'),
    life: 2500,
    closable: false,
  })
}

async function saveCode(
  value: string,
  kind: 'manual' | 'barcode',
  format: string,
): Promise<string | null> {
  const code = normalizeVatNo(value)
  if (!code || savingCode.value) return null
  savingCode.value = true
  manual.value = ''
  const method = methodFromKind(kind)
  try {
    const matches = await lookupScanMatches(code)
    const outcome = await classifyScanResult(matches)
    const { scanResult, persistMatches, needsPositionPick, needsMultiLocationPick } = outcome

    if (scanResult === 'NotFound' || !outcome.primary) {
      const row: ScanTableRow = {
        sticker: code,
        qty: formatQty(1, 1),
        name: '',
        orderCode: '',
        originalWposition: '',
        status: 'notFound',
      }
      const payload = await buildScanCommandPayload(row, 'NotFound', 1, code, method)
      if (!payload) {
        toastNeedSession()
        return null
      }
      await persistScan(code, kind, format)
      const commandId = await queueAndMaybeSubmit(row, 'NotFound', 1, code, method)
      await refreshUnknownBadgeCount()
      await openResult('notFound', row, { vatNo: code })
      return commandId
    }

    const primary = outcome.primary
    const expect = expectCountOf(primary)
    const savedScan = parseQty(primary.qty).count
    const savedOrExpect = savedScan > 0 ? savedScan : expect

    const status = rowStatusFromScanResult(scanResult)
    const complete = assetIsComplete(primary)
    // Success (no qty input): use SQLite/API saved scanCount, else count.
    // Exist complete: keep saved for dialog; incomplete non-Success: expect.
    const scannedCount = status === 'duplicate' ? savedScan || 1 : 1
    let displayCount =
      scanResult === 'Success' ? savedOrExpect : complete ? scannedCount : expect
    const qty = formatQty(displayCount, expect)
    const row: ScanTableRow = {
      ...primary,
      qty,
      status,
      orderCode: primary.orderCode,
      originalWposition: primary.asset?.wPosition?.trim() || primary.originalWposition,
    }

    // Multi/Wrong pick / Success / complete Dup: defer until dialog Save.
    const deferSubmit =
      Boolean(needsPositionPick) ||
      Boolean(needsMultiLocationPick) ||
      scanResult === 'WrongWposition' ||
      scanResult === 'Success' ||
      (complete && scanResult === 'Exist')

    if (!deferSubmit) {
      const submitScanCount = complete ? scannedCount : expect
      const payload = await buildScanCommandPayload(row, scanResult, submitScanCount, code, method)
      if (!payload) {
        toastNeedSession()
        return null
      }
      for (const match of persistMatches) {
        match.qty = qty
        match.status = status
      }
      await persistLocalProgress(
        persistMatches,
        localStatusFromScanResult(scanResult),
        displayCount,
      )
      await persistScan(code, kind, format)
      await openResult(status, row, { vatNo: code })
      return await queueAndMaybeSubmit(row, scanResult, submitScanCount, code, method)
    }

    pendingSubmitMethod.value = method
    await persistScan(code, kind, format)
    await openResult(status, row, {
      needsPositionPick: Boolean(needsPositionPick),
      needsMultiLocationPick: Boolean(needsMultiLocationPick),
      vatNo: code,
    })
    return null
  } finally {
    savingCode.value = false
  }
}

async function saveResultQty() {
  if (submittingResult.value) return
  submittingResult.value = true
  try {
    const status = resultStatus.value
    if (status !== 'duplicate' && status !== 'wrongWposition' && status !== 'success') return
    if (
      resultAwaitingPositionPick.value ||
      resultAwaitingMultiPick.value ||
      !canConfirmResult.value
    ) {
      return
    }
    if (
      status === 'duplicate' &&
      !resultFromPositionPick.value &&
      !resultMultiLocationPick.value &&
      !resultIsComplete.value
    ) {
      return
    }
    if (
      (status === 'wrongWposition' ||
        resultFromPositionPick.value ||
        resultMultiLocationPick.value) &&
      !resultWrongPickId.value
    ) {
      return
    }

    const code = resultSticker.value

    let persistMatches: ScanTableRow[] = []
    let primary: ScanTableRow | undefined

    if (resultMultiLocationPick.value) {
      const picked = resultWrongOptions.value.find((item) => item.value === resultWrongPickId.value)
      primary = picked?.row
      if (!primary) return
      persistMatches = [primary]
    } else if (resultFromPositionPick.value || status === 'wrongWposition') {
      const picked = resultWrongOptions.value.find((item) => item.value === resultWrongPickId.value)
      primary = picked?.row
      if (!primary) return
      persistMatches = [primary]
    } else {
      const matches = await lookupScanMatches(code)
      const sessionFactoryId = session.value?.factoryId
      const sameFactory = matches.filter((row) => rowFactoryId(row) === sessionFactoryId)
      const pool = sameFactory.length ? sameFactory : matches
      const locationHits: ScanTableRow[] = []
      for (const row of pool) {
        if (await locationMatches(row)) locationHits.push(row)
      }
      persistMatches = locationHits.length ? locationHits : pool.slice(0, 1)
      primary = persistMatches[0]
      if (!primary) return
    }

    const needsEnteredCount =
      resultFromPositionPick.value ||
      resultMultiLocationPick.value ||
      status === 'wrongWposition' ||
      resultIsComplete.value ||
      status === 'success'
    // Empty input → resultScanMin (= count/expect); entered value → use as scanCount.
    let scanCount = needsEnteredCount
      ? resultCount.value == null || resultCount.value < 1
        ? resultScanMin.value
        : resultCount.value
      : resultExpect.value
    const qty = formatQty(scanCount, resultExpect.value)
    const scanResult: AiScanResultCode = resultMultiLocationPick.value
      ? status === 'wrongWposition'
        ? 'WrongWposition'
        : status === 'duplicate'
          ? 'Exist'
          : 'Success'
      : resultFromPositionPick.value || status === 'wrongWposition'
        ? 'WrongWposition'
        : status === 'duplicate'
          ? 'Exist'
          : status === 'success'
            ? 'Success'
            : 'WrongWposition'
    const localStatus = localStatusFromScanResult(scanResult)

    for (const match of persistMatches) {
      match.qty = qty
      match.status = status
    }
    const row: ScanTableRow = {
      ...primary,
      qty,
      status,
      orderCode: primary.orderCode,
      originalWposition: primary.asset?.wPosition?.trim() || primary.originalWposition,
    }
    const method = pendingSubmitMethod.value
    const payload = await buildScanCommandPayload(row, scanResult, scanCount, code, method)
    if (!payload) {
      toastNeedSession()
      return
    }
    await persistLocalProgress(persistMatches, localStatus, scanCount)
    resultCount.value = scanCount
    resultOpen.value = false
    resultAwaitingPositionPick.value = false
    resultFromPositionPick.value = false
    resultMultiLocationPick.value = false
    resultAwaitingMultiPick.value = false
    resultFilterMatched.value = true
    pendingSubmitMethod.value = null
    const commandId = await queueAndMaybeSubmit(row, scanResult, scanCount, code, method)
    await bindEvidenceIfMatching(commandId, code)
  } finally {
    submittingResult.value = false
  }
}

function dismissWrongPositionDialog() {
  resultOpen.value = false
  resultAwaitingPositionPick.value = false
  resultFromPositionPick.value = false
  resultMultiLocationPick.value = false
  resultAwaitingMultiPick.value = false
  resultFilterMatched.value = true
  pendingSubmitMethod.value = null
}

function confirmResultDialog() {
  if (
    resultMultiLocationPick.value ||
    resultFromPositionPick.value ||
    resultStatus.value === 'wrongWposition' ||
    resultStatus.value === 'success'
  ) {
    void saveResultQty()
    return
  }
  resultOpen.value = false
  pendingSubmitMethod.value = null
}

useBarcodeWedge(async (value) => {
  if (!canScanItems.value || scanActionBusy.value) return
  await saveCode(value, 'barcode', 'WEDGE')
})

async function saveManual(): Promise<string | null> {
  if (!canScanItems.value || savingCode.value) return null
  return saveCode(manual.value, 'manual', 'MANUAL')
}

async function openManualDialog() {
  if (!canScanItems.value || scanActionBusy.value) return
  manualCloseAfterSubmit = false
  // Plain manual entry: never carry a draft photo.
  await discardPendingEvidence()
  manualDialogOpen.value = true
}

async function onManualDialogHide() {
  manual.value = ''
  if (manualCloseAfterSubmit) {
    manualCloseAfterSubmit = false
    return
  }
  await discardPendingEvidence()
}

function closeManualDialog() {
  manualDialogOpen.value = false
}

/** Toolbar camera: shoot first, then open dialog to type vatNo and bind photo. */
async function startEvidenceCaptureFlow() {
  if (!canScanItems.value || scanActionBusy.value) return
  const cycleId = session.value?.cycleId
  if (cycleId === undefined) {
    toastNeedSession()
    return
  }
  capturingEvidence.value = true
  try {
    if (pendingEvidence.value) await discardPendingEvidence()
    pendingEvidence.value = await captureEvidencePhoto({ cycleId, vatNo: 'pending' })
    manualCloseAfterSubmit = false
    manualDialogOpen.value = true
  } catch {
    await discardPendingEvidence()
    // toast.add({
    //   severity: 'warn',
    //   summary: t('scan.evidenceCaptureError'),
    //   life: 3000,
    //   closable: false,
    // })
  } finally {
    capturingEvidence.value = false
  }
}

async function clearManualEvidence() {
  await discardPendingEvidence()
  manualDialogOpen.value = false
}

async function submitManualDialog() {
  const code = manual.value.trim()
  if (!canScanItems.value || !code || savingCode.value) return
  if (pendingEvidence.value && pendingEvidence.value.vatNo !== code) {
    pendingEvidence.value = { ...pendingEvidence.value, vatNo: code }
  }
  const commandId = await saveManual()
  await bindEvidenceIfMatching(commandId, code)
  manualCloseAfterSubmit = true
  manualDialogOpen.value = false
  manual.value = ''
}

function isQrScan(result: ScanResult): boolean {
  return result.kind === 'qr' || result.format.toLowerCase().includes('qr')
}

/** QR beats other formats. Among those, keep the code already stored for this cycle. */
async function pickScanResult(results: ScanResult[]): Promise<ScanResult> {
  const qr = results.filter(isQrScan)
  const pool = qr.length ? qr : results
  const cycleId = session.value?.cycleId
  if (cycleId !== undefined && pool.length > 1) {
    const seen = new Set<string>()
    for (const item of pool) {
      const code = normalizeVatNo(item.value)
      if (!code || seen.has(code)) continue
      seen.add(code)
      const rows = await lookupOfflineAssetScansByVatNo(cycleId, code)
      if (rows.length) return item
    }
  }
  return pool[0]!
}

async function checkQR() {
  if (!canScanItems.value || scanActionBusy.value) return
  checking.value = true
  try {
    let results: ScanResult[]
    try {
      if (isNative()) {
        results = await scanNativeOnly()
      } else {
        results = [await scanWithLiveFallback()]
      }
    } catch (err) {
      if (isScanCanceled(err)) return
      toast.add({
        severity: 'warn',
        summary: t('scan.scanFallbackManual'),
        detail: err instanceof Error ? err.message : String(err),
        life: 3500,
        closable: false,
      })
      return
    }
    const result = await pickScanResult(results)
    try {
      await saveCode(result.value, 'barcode', result.format || 'MLKIT')
    } catch (err) {
      toast.add({
        severity: 'warn',
        summary: err instanceof Error ? err.message : t('scan.commandError'),
        life: 3500,
        closable: false,
      })
    }
  } finally {
    checking.value = false
  }
}

</script>

<template>
  <div class="page-fill gap-2 overflow-hidden">
    <div class="page-fill-panel rounded-2xl border border-line bg-white p-2 shadow-panel">
      <div class="scan-location-bar flex shrink-0 min-w-0 items-center gap-3">
        <div class="min-w-0 flex-1">
          <p class="scan-location-bar__label m-0">{{ t('scan.locationTitle') }}</p>
          <p class="scan-location-bar__legend m-0">
            {{ t('scan.warehouse') }}
            <span aria-hidden="true"> -> </span>
            {{ t('scan.responsibleUnit') }}
            <span aria-hidden="true"> -> </span>
            {{ t('scan.organization') }}
            <span aria-hidden="true"> -> </span>
            {{ t('scan.position') }}
          </p>
          <p class="scan-location-bar__value m-0" :title="locationSummary">
            {{ locationSummary }}
          </p>
        </div>
        <Button class="shrink-0" size="large" icon="pi pi-filter" @click="openLocationDialog"
          :disabled="scanActionBusy" />
      </div>

      <Dialog v-model:visible="locationDialogOpen" modal class="scan-page-dialog scan-page-dialog--sm"
        :header="t('scan.changeLocationDialogTitle')" @hide="closeLocationDialog">
        <div class="mb-3 mt-2">
          <FloatLabel class="min-w-0">
            <Select input-id="warehouse" v-model="draftWarehouse" show-clear append-to="body"
              :options="warehouseOptions" option-label="label" option-value="value" class="w-full"
              @before-show="onWarehouseShow" @update:model-value="onDraftWarehouseChange" />
            <label for="warehouse">{{ t('scan.warehouse') }}</label>
          </FloatLabel>
        </div>

        <div class="mb-3 min-w-0">
          <FloatLabel class="min-w-0 w-full">
            <Select input-id="responsibleUnit" v-model="draftResponsibleUnit" append-to="body"
              :options="responsibleUnitOptions" option-label="label" option-value="value" class="w-full" filter
              show-clear :disabled="!draftWarehouse" @pointerdown="refreshLocationSelectOnOpen('unit')"
              @before-show="refreshLocationSelectOnOpen('unit')" />
            <label for="responsibleUnit">{{ t('scan.responsibleUnit') }}</label>
          </FloatLabel>
        </div>

        <div class="mb-3 min-w-0">
          <FloatLabel class="min-w-0 w-full">
            <Select input-id="organization" v-model="draftOrganization" append-to="body" :options="organizationOptions"
              option-label="label" option-value="value" class="organization-select w-full" filter show-clear
              :disabled="!draftWarehouse" :loading="loadingOrganizations" :pt="{
                overlay: { class: 'organization-select-overlay', style: organizationOverlayStyle },
                listContainer: { class: 'w-full' },
                list: { class: 'w-full' },
                option: { class: 'organization-select-option w-full' },
                optionLabel: { class: 'organization-select-option-label' },
                label: { class: 'organization-select-label' },
              }" @pointerdown="refreshLocationSelectOnOpen('organization')" @before-show="onOrganizationShow">
              <template #option="slotProps">
                <span class="organization-select-option-row">
                  <i v-if="slotProps.option.complete" class="pi pi-check-circle position-select-option-check"
                    aria-hidden="true" />
                  <i v-else class="pi pi-clipboard" aria-hidden="true" />
                  <span class="organization-select-option-label">{{ slotProps.option.label }}</span>
                </span>
              </template>
            </Select>
            <label for="organization">{{ t('scan.organization') }}</label>
          </FloatLabel>
        </div>

        <div class="mb-3 min-w-0">
          <FloatLabel class="min-w-0 w-full">
            <Select input-id="position" v-model="draftPosition" append-to="body" :options="positionOptions"
              option-label="label" option-value="value" class="position-select w-full" filter show-clear
              :disabled="!draftWarehouse" :loading="loadingPositions" :pt="{
                overlay: { class: 'position-select-overlay', style: positionOverlayStyle },
                listContainer: { class: 'w-full' },
                list: { class: 'w-full' },
                option: { class: 'position-select-option w-full' },
                optionLabel: { class: 'position-select-option-label' },
                label: { class: 'position-select-label' },
              }" @pointerdown="refreshLocationSelectOnOpen('position')" @before-show="onPositionShow">
              <template #option="slotProps">
                <span class="position-select-option-row">
                  <i v-if="slotProps.option.complete" class="pi pi-check-circle position-select-option-check"
                    aria-hidden="true" />
                  <i v-else class="pi pi-clipboard" aria-hidden="true" />
                  <span class="position-select-option-label">{{ slotProps.option.label }}</span>
                </span>
              </template>
            </Select>
            <label for="position">{{ t('scan.position') }}</label>
          </FloatLabel>
        </div>

        <div class="mt-4 flex shrink-0 flex-wrap justify-end gap-2">
          <Button :label="t('common.cancel')" size="large" severity="secondary" :disabled="applyingLocation"
            @click="closeLocationDialog" />
          <Button :label="t('scan.clearAllFilters')" size="large" severity="secondary" icon="pi pi-filter-slash"
            :disabled="!canClearDraftLocation || applyingLocation || loadingOrganizations || loadingPositions"
            @click="clearAllLocationFilters" />
          <Button :label="t('scan.apply')" size="large" :loading="applyingLocation"
            :disabled="!canApplyLocation || !canClearDraftLocation || applyingLocation || loadingOrganizations || loadingPositions"
            @click="applyLocation" />
        </div>
      </Dialog>

      <div class="scan-list flex min-h-0 flex-1 flex-col">
        <div class="scan-list__toolbar mb-2 flex shrink-0 flex-nowrap items-stretch gap-2">
          <div class="scan-filter-chips flex min-w-0 flex-1 items-stretch gap-2">
            <button v-for="opt in listFilterOptions" :key="opt.value" type="button" class="scan-filter-chip"
              :class="{ 'scan-filter-chip--active': listFilter === opt.value }" :disabled="filterDisabled"
              @click="selectListFilter(opt.value)">
              <span class="scan-filter-chip__label">{{ opt.label }}</span>
              <span class="scan-filter-chip__count">{{ opt.count }}</span>
            </button>
          </div>
          <span class="unknown-scan-btn">
            <Button icon="pi pi-exclamation-triangle" severity="danger" size="large" :disabled="!canScan"
              :loading="loadingAreaSummary" :aria-label="t('scan.areaSummaryTitle')" @click="openAreaSummary" />
            <span v-if="unknownBadgeCount > 0" class="scan-btn-badge scan-btn-badge--unknown"
              :class="{ 'scan-btn-badge--wide': unknownBadgeCount >= 100 }" aria-hidden="true">
              {{ unknownBadgeLabel }}
            </span>
          </span>
        </div>
        <div ref="tableWrapRef" class="table-wrap-fill">
          <DataTable :value="toCheckItems" :loading="loadingAssets" row-hover scrollable scroll-height="flex"
            :row-class="toCheckRowClass">
            <template #empty>
              <div
                class="table-empty flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-muted">
                <i class="pi pi-inbox text-[1.75rem]" />
                <p class="m-0 font-semibold text-ink">{{ t('scan.emptyTitle') }}</p>
                <p class="m-0">{{ t('scan.emptyHint') }}</p>
              </div>
            </template>
            <Column :header="t('scan.index')" header-class="scan-col-tight-start" body-class="scan-col-tight-start">
              <template #body="{ index }">
                <span>{{ index + 1 }}</span>
              </template>
            </Column>
            <Column field="sticker" :header="t('scan.sticker')" header-class="scan-col-tight"
              body-class="scan-col-tight">
              <template #body="{ data }">
                <span>{{ data.sticker }}</span>
              </template>
            </Column>
            <Column field="qty" :header="t('scan.qty')">
              <template #body="{ data }">
                <span>{{ data.qty }}</span>
              </template>
            </Column>
            <Column field="name" :header="t('scan.name')"
              :style="toCheckItems ? undefined : { width: '350px', maxWidth: '350px' }" header-class="scan-col-name"
              body-class="scan-col-name">
              <template #body="{ data }">
                <span class="scan-col-name__text">{{ data.name }}</span>
              </template>
            </Column>
            <Column field="orderCode" :header="t('scan.orderCode')" header-class="scan-col-tight-end"
              body-class="scan-col-tight-end">
              <template #body="{ data }">
                <span>{{ data.orderCode }}</span>
              </template>
            </Column>
          </DataTable>
        </div>
      </div>
    </div>

    <div class="scan-actions flex shrink-0 gap-2">
      <span class="unknown-scan-btn shrink-0">
        <Button icon="pi pi-cloud-upload" size="large" :loading="syncBusy"
          :disabled="!canStartSync || (scanActionBusy && !syncBusy)" :aria-label="t('scan.syncTitle')"
          @click="openScanCommandSync" />
        <span v-if="pendingSyncCount > 0" class="scan-btn-badge scan-btn-badge--sync"
          :class="{ 'scan-btn-badge--wide': pendingSyncCount >= 100 }" aria-hidden="true">
          {{ pendingSyncBadgeLabel }}
        </span>
      </span>
      <Button icon="pi pi-camera" size="large" :aria-label="t('scan.captureEvidence')" :loading="capturingEvidence"
        :disabled="!canScanItems || scanActionBusy" @click="startEvidenceCaptureFlow" />
      <Button icon="pi pi-file-edit" size="large" :disabled="!canScanItems || scanActionBusy"
        :aria-label="t('scan.manualTitle')" @click="openManualDialog" />
      <Button class="w-full" :label="t('scan.checkQRCode')" icon="pi pi-qrcode" size="large" :loading="checking"
        :disabled="!canScanItems || scanActionBusy" @click="checkQR" />
    </div>

    <Dialog v-model:visible="manualDialogOpen" modal class="scan-page-dialog scan-page-dialog--xs"
      :header="t('scan.manualTitle')" @hide="onManualDialogHide">
      <div v-if="pendingEvidence" class="manual-evidence-preview">
        <img :src="pendingEvidence.previewUrl" alt="" class="manual-evidence-preview__img" />
        <div class="manual-evidence-preview__meta">
          <p class="m-0 text-lg text-green-500">{{ t('scan.evidenceReady') }}</p>
        </div>
      </div>
      <div class="mt-2 flex items-center gap-2" :class="{ 'mt-4': pendingEvidence }">
        <FloatLabel class="min-w-0 flex-1">
          <InputText id="manual-input" name="manual-input" :model-value="manual" class="w-full uppercase"
            autocapitalize="characters" :disabled="!canScanItems"
            @update:model-value="manual = String($event ?? '').toUpperCase()" @keydown.enter="submitManualDialog" />
          <label for="manual-input">{{ pendingEvidence ? t('scan.pendingEvidencePlaceholder') :
            t('scan.manualPlaceholder')
            }}</label>
        </FloatLabel>
      </div>
      <div class="mt-4 flex justify-end gap-2">
        <Button v-if="pendingEvidence" :label="t('common.cancel')" size="large" severity="secondary"
          @click="clearManualEvidence" />
        <Button v-else :label="t('common.cancel')" size="large" severity="secondary" @click="closeManualDialog" />
        <Button :label="t('scan.send')" size="large"
          :disabled="!pendingEvidence && !canScanItems || !manual.trim() || savingCode" @click="submitManualDialog" />
      </div>
    </Dialog>

    <Teleport to="body">
      <div v-if="liveScanOpen" class="live-scan-overlay" role="dialog" aria-modal="true"
        :aria-label="t('scan.liveScanTitle')">
        <div class="live-scan-overlay__bar">
          <p class="live-scan-overlay__hint m-0">{{ t('scan.liveScanHint') }}</p>
          <Button :label="t('scan.liveScanClose')" size="large" severity="secondary" @click="closeLiveScanOverlay" />
        </div>
        <div :id="LIVE_SCAN_ELEMENT_ID" class="live-scan-overlay__reader" />
      </div>
    </Teleport>

    <Dialog v-model:visible="resultOpen" modal :header="resultTitle"
      :class="['scan-page-dialog', 'scan-page-dialog--xs', 'scan-result-dialog', resultDialogStatusClass]">
      <div v-if="showPositionPickSelect" class="scan-result-wrong-pick">
        <FloatLabel class="scan-result-wrong-pick__field min-w-0 w-full">
          <Select input-id="result-wrong-position" v-model="resultWrongPickId" class="scan-result-wrong-select w-full"
            filter append-to="body" :options="resultWrongOptions" option-label="label" option-value="value" show-clear
            :pt="{
              overlay: { class: 'scan-result-wrong-select-overlay' },
              listContainer: { class: 'w-full' },
              list: { class: 'w-full' },
              option: { class: 'scan-result-wrong-select-option w-full' },
              optionLabel: { class: 'scan-result-wrong-select-option-label' },
              label: { class: 'scan-result-wrong-select-label' },
            }" :loading="loadingWrongOptions" @before-show="onWrongPositionBeforeShow"
            @update:model-value="onWrongPositionPick" />
          <label for="result-wrong-position">{{ t('scan.pickWrongPositionPlaceholder') }}</label>
        </FloatLabel>
      </div>
      <div v-if="resultSticker" class="scan-result-row pl-2">
        <p class="scan-result-label">{{ t('scan.sticker') }}</p>
        <p :class="['scan-result-value', resultValueClass]">{{ resultSticker }}</p>
      </div>
      <template v-if="showResultDetails">
        <div v-if="resultName" class="scan-result-row pl-2">
          <p class="scan-result-label">{{ t('scan.name') }}</p>
          <p :class="['scan-result-value', resultValueClass]">{{ resultName }}</p>
        </div>
        <template v-if="showResultOrigin">
          <div class="scan-result-loc-group scan-result-loc-group--current">
            <p class="scan-result-loc-group__title">{{ t('scan.currentLocationGroup') }}</p>
            <div v-if="currentWarehouseLabel" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.currentWarehouse') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ currentWarehouseLabel }}</p>
            </div>
            <div v-if="currentOrderCode" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.currentOrderCode') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ currentOrderCode }}</p>
            </div>
            <div v-if="currentPositionLabel" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.currentWposition') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ currentPositionLabel }}</p>
            </div>
          </div>
          <div class="scan-result-loc-group scan-result-loc-group--origin">
            <p class="scan-result-loc-group__title">{{ t('scan.originLocationGroup') }}</p>
            <div v-if="resultOriginalFactory" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.originFactory') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ resultOriginalFactory }}</p>
            </div>
            <div v-if="resultOriginalWarehouse" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.originWarehouse') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ resultOriginalWarehouse }}</p>
            </div>
            <div v-if="resultOriginalOrg" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.originOrganization') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ resultOriginalOrg }}</p>
            </div>
            <div v-if="resultOriginalPosition" class="scan-result-row">
              <p class="scan-result-label">{{ t('scan.originalWposition') }}</p>
              <p :class="['scan-result-value', resultValueClass]">{{ resultOriginalPosition }}</p>
            </div>
          </div>
        </template>
        <div class="scan-result-row pl-2">
          <p class="scan-result-label">{{ t('scan.qty') }}</p>
          <div v-if="editableResultQty" class="scan-result-qty">
            <InputNumber input-id="result-qty" v-model="resultCount" class="scan-result-qty-input" :use-grouping="false"
              :max-fraction-digits="0" inputmode="numeric" :placeholder="String(resultScanMin)" />
            <span :class="['scan-result-qty-expect', resultValueClass]">/{{ resultExpect }}</span>
          </div>
          <p v-else :class="['scan-result-value', resultValueClass]">{{ resultCount }}/{{ resultExpect }}</p>
        </div>
      </template>
      <template #footer>
        <Button v-if="showResultCancel" :label="t('common.cancel')" size="large" severity="secondary"
          @click="dismissWrongPositionDialog()" />
        <Button v-if="showResultSaveButton" :label="t('common.save')" size="large"
          :disabled="submittingResult || !canConfirmResult" :loading="submittingResult" @click="saveResultQty" />
        <Button v-else-if="!resultMultiLocationPick" :label="t('common.ok')" size="large"
          :disabled="submittingResult || !canConfirmResult" :loading="submittingResult" @click="confirmResultDialog" />
      </template>
    </Dialog>

    <Dialog v-model:visible="areaSummaryOpen" modal dismissable-mask class="scan-page-dialog"
      :header="t('scan.areaSummaryTitle')" @hide="closeAreaSummary">
      <div v-if="loadingAreaSummary" class="py-4 text-center text-muted">
        <i class="pi pi-spin pi-spinner" />
      </div>
      <div v-else>
        <p v-if="!areaSummaryUnknownItems.length" class="m-0 text-sm text-muted">
          {{ t('scan.areaSummaryEmptyUnknown') }}
        </p>
        <DataTable v-else :value="areaSummaryUnknownItems" size="small" scrollable scroll-height="400px"
          class="scan-area-summary-table">
          <Column field="vatNo" :header="t('scan.sticker')" />
          <Column field="scanCount" :header="t('scan.areaSummaryScanCount')" />
          <Column :header="t('scan.areaSummaryPhoto')" style="width: 3.5rem">
            <template #body="{ data }">
              <i v-if="data.hasPhoto" class="pi pi-image text-muted" aria-hidden="true" />
            </template>
          </Column>
          <Column field="lastAt" :header="t('scan.time')">
            <template #body="{ data }">
              {{ formatVnTime(data.lastAt) }}
            </template>
          </Column>
        </DataTable>
      </div>

      <template #footer>
        <Button :label="t('common.ok')" size="large" @click="closeAreaSummary" />
      </template>
    </Dialog>
  </div>
</template>
