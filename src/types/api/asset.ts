export interface AssetQueryResultRequest {
  page?: number
  pageSize?: number
  factoryId?: number | null
  warehouseId?: number | null
  wPositionId?: number | null
  /** Position the item was scanned at. */
  scanWPositionId?: number | null
  cycleId?: number | null
  /** Exact match; return every location of this code in the cycle. */
  vatNo?: string | null
  orderCode?: string | null
  name?: string | null
  isComplete?: boolean
  responsibleUnit?: string | null
  /** User id who scanned. */
  scanBy?: string | null
  /** Scan outcome code: Success, Exist, or WrongWposition. */
  scanResult?: string | null
  /** Scan time range start (local wall-clock `YYYY-MM-DDTHH:mm:ss`). */
  scanAtFrom?: string | null
  /** Scan time range end (local wall-clock `YYYY-MM-DDTHH:mm:ss`). */
  scanAtTo?: string | null
}

export interface ViewAssetInfo {
  id?: string
  factoryId?: number
  tenantId?: string | null
  warehouseId?: number
  factoryName?: string | null
  warehouseName?: string | null
  wPositionId?: number
  wPosition?: string | null
  vatNo?: string | null
  styleDocTreeId?: number
  orderCode?: string | null
  styleCode?: string | null
  materialId?: number
  materialName?: string | null
  materialEnName?: string | null
  materialCode?: string | null
  materialClass?: string | null
  materialSubClass?: string | null
  responsibleUnit?: string | null
  materialUnitId?: number
  materialUnitNo?: string | null
  managementAccounting?: string | null
  assetState?: string | null
  quality?: string | null
  rollNo?: string | null
  batchNo?: string | null
  count?: number
}

export interface AssetQueryResult {
  items?: ViewAssetInfo[] | null
  totalCount: number
  page: number
  pageSize: number
  totalPage?: number
  hasNextPage?: boolean
  hasPreviousPage?: boolean
}

export interface ViewAssetInfoScanResult extends ViewAssetInfo {
  cycleId?: number
  scanResult?: string | null
  scanCount?: number | null
  scanAt?: string | null
  scanBy?: string | null
  scanWPositionId?: number
  scanWPosition?: string | null
  isComplete?: boolean
  isSuccess?: boolean
  isWarning?: boolean
  isError?: boolean
  imageUrl?: string | null
}

/** Item from POST /applog/aisflvc/queryresult. */
export interface ViewAssetInfoScanFailLog {
  id?: string
  cycleId?: number
  method?: string | null
  vatNo?: string | null
  scanWPositionId?: number
  scanWPosition?: string | null
  scanOrg?: string | null
  imageUrl?: string | null
  createdAt?: string | null
  createdName?: string | null
}

export interface AssetInfoScanFailLogQueryRequest {
  page?: number
  pageSize?: number
  cycleId?: number | null
  vatNo?: string | null
  scanWPositionId?: number | null
  scanOrg?: string | null
  /** How the code was entered: "Scan" or "KeyInput". */
  method?: string | null
  /** User id who created the fail log. */
  createdBy?: string | null
  /** Created time range start (local wall-clock `YYYY-MM-DDTHH:mm:ss`). */
  createdAtFrom?: string | null
  /** Created time range end (local wall-clock `YYYY-MM-DDTHH:mm:ss`). */
  createdAtTo?: string | null
}

export interface AssetInfoScanResultQueryResult {
  items?: ViewAssetInfoScanResult[] | null
  totalCount: number
  page: number
  pageSize: number
  totalPage?: number
  hasNextPage?: boolean
  hasPreviousPage?: boolean
}

export interface AssetInfoScanFailLogQueryResult {
  items?: ViewAssetInfoScanFailLog[] | null
  totalCount: number
  page: number
  pageSize: number
  totalPage?: number
  hasNextPage?: boolean
  hasPreviousPage?: boolean
}

export type AiScanResultCode =
  | 'Success'
  | 'WrongFactory'
  | 'WrongWarehouse'
  | 'WrongOrganization'
  | 'WrongWposition'
  | 'MultiItems'
  | 'Exist'
  | 'NotFound'
  /** @deprecated legacy payloads still in offline queue */
  | 'Ok'
  | 'Duplicate'

/** Body for POST /asset/aisrc/command — only these fields. */
export interface CreateAiScanResultRequest {
  factoryId: number
  tenantId?: string | null
  warehouseId: number
  wPositionId: number
  wPosition?: string | null
  vatNo?: string | null
  orderCode?: string | null
  materialName?: string | null
  count: number
  cycleId: number
  scanResult?: string | null
  scanCount: number
  scanAt?: string | null
  scanBy: string
  /** Position the user had selected when scanning (not the asset's original position). */
  scanWPositionId?: number | null
  scanWPosition?: string | null
  /** Organization Select value at scan time (name or code). */
  scanOrg?: string | null
  /** How the code was entered: "Scan" (camera/wedge) or "KeyInput" (manual). */
  method?: string | null
}

/** Online create may attach Image as binary; sync batch uses optional IFormFile Blob. */
export type CreateAiScanResultWithImage = CreateAiScanResultRequest & {
  image?: Blob | null
}

export type SyncAiScanResultItem = CreateAiScanResultRequest & {
  image?: Blob | null
}

/** POST /applog/aisflc/create (multipart) / sync /sync/sc/syncaisfl */
export interface CreateScanFailLogRequest {
  vatNo: string
  cycleId: number
  createdAt: string
  createdBy: string
  scanWPositionId?: number | null
  scanWPosition?: string | null
  /** Organization Select value at scan time (name or code). */
  scanOrg?: string | null
  /** How the code was entered: "Scan" (camera/wedge) or "KeyInput" (manual). */
  method?: string | null
  image?: Blob | null
}

export interface SyncScanFailLogItem {
  vatNo: string
  cycleId: number
  createdAt: string
  createdBy: string
  scanWPositionId?: number | null
  scanWPosition?: string | null
  /** Organization Select value at scan time (name or code). */
  scanOrg?: string | null
  /** How the code was entered: "Scan" (camera/wedge) or "KeyInput" (manual). */
  method?: string | null
  image?: Blob | null
}
