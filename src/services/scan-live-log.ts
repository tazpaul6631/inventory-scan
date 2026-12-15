import { Capacitor } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import * as XLSX from 'xlsx'
import type { CreateAiScanResultRequest } from '@/types/api'
import { toApiLocalDateTime } from '@/utils/localDateTime'

/** Workbook under Documents/Inventory Scan — survives UI limits and delete-all. */
const SCAN_LIVE_LOG_PATH = 'Inventory Scan/scan-live-log.xlsx'
const SCAN_LIVE_LOG_CSV_PATH = 'Inventory Scan/scan-live-log.csv'
const SHEET_NAME = 'ScanLog'

const COLUMNS = [
  'FactoryId',
  'TenantId',
  'WarehouseId',
  'WPositionId',
  'WPosition',
  'VatNo',
  'OrderCode',
  'MaterialName',
  'Count',
  'CycleId',
  'ScanResult',
  'ScanCount',
  'ScanAt',
  'ScanBy',
  'ScanWPositionId',
  'ScanWPosition',
  'ScanOrg',
  'Method',
] as const

const COLUMN_WIDTHS = [10, 10, 14, 14, 30, 20, 12, 35, 8, 10, 14, 12, 18, 16, 16, 30, 24, 10]

/** Numeric API fields stay numbers in Excel. */
const NUMERIC_COLUMNS = new Set([0, 2, 3, 8, 9, 11, 14])
const SCAN_AT_INDEX = 12
const SCAN_AT_FORMAT = 'dd/mm/yyyy hh:mm:ss'
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/

type Cell = string | number | null

/** Excel date serial for a Vietnam wall-clock time. Device timezone does not shift the clock. */
function excelSerialFromScanAt(value: string): number | null {
  const match = WALL_CLOCK.exec(toApiLocalDateTime(value))
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) / 86400000 + 25569
}

function scanAtCell(value: string | number | null | undefined): Cell {
  if (value == null || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const text = String(value).trim()
  if (!text) return null
  return excelSerialFromScanAt(text) ?? text
}

function emptyToNull(value: string | number | null | undefined): Cell {
  if (value == null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const text = value.trim()
  return text ? text : null
}

function asCell(value: string, index: number): Cell {
  const text = value.trim()
  if (!text) return null
  if (index === SCAN_AT_INDEX) return scanAtCell(value)
  if (!NUMERIC_COLUMNS.has(index)) return value
  const number = Number(text)
  return Number.isFinite(number) ? number : value
}

function payloadRow(item: CreateAiScanResultRequest): Cell[] {
  return [
    item.factoryId,
    emptyToNull(item.tenantId),
    item.warehouseId,
    item.wPositionId,
    emptyToNull(item.wPosition),
    emptyToNull(item.vatNo),
    emptyToNull(item.orderCode),
    emptyToNull(item.materialName),
    item.count,
    item.cycleId,
    emptyToNull(item.scanResult),
    item.scanCount,
    scanAtCell(item.scanAt),
    emptyToNull(item.scanBy),
    item.scanWPositionId ?? null,
    emptyToNull(item.scanWPosition),
    emptyToNull(item.scanOrg),
    emptyToNull(item.method),
  ]
}

function isHeaderRow(cells: string[]): boolean {
  if (cells.length === 3 && cells.map((cell) => cell.trim()).join(',') === 'Barcode,Type,DateNow') {
    return true
  }
  return cells.length === COLUMNS.length && cells.every((cell, index) => cell.trim() === COLUMNS[index])
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const source = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        cell += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === ',') {
      row.push(cell)
      cell = ''
    } else if (char === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (char !== '\r') {
      cell += char
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

function rowsFromCsv(text: string): Cell[][] {
  const imported: Cell[][] = []
  for (const cells of parseCsv(text)) {
    if (cells.every((cell) => !cell.trim()) || isHeaderRow(cells) || cells.length !== COLUMNS.length) {
      continue
    }
    imported.push(cells.map((cell, index) => asCell(cell, index)))
  }
  return imported
}

function rowsFromSheet(sheet: XLSX.WorkSheet): Cell[][] {
  const raw = XLSX.utils.sheet_to_json<(string | number | boolean | null)[]>(sheet, {
    header: 1,
    raw: true,
    defval: null,
    blankrows: false,
  })
  const body = raw.slice(1)
  return body.map((row) =>
    COLUMNS.map((_, index) => {
      const value = row[index]
      if (value == null || value === '') return null
      if (index === SCAN_AT_INDEX) return scanAtCell(typeof value === 'number' ? value : String(value))
      if (typeof value === 'number') return Number.isFinite(value) ? value : null
      return String(value)
    }),
  )
}

function workbookFor(rows: Cell[][]): XLSX.WorkBook {
  const sheet = XLSX.utils.aoa_to_sheet([Array.from(COLUMNS), ...rows])
  for (let rowIndex = 1; rowIndex <= rows.length; rowIndex += 1) {
    const cell = sheet[XLSX.utils.encode_cell({ r: rowIndex, c: SCAN_AT_INDEX })]
    if (!cell || cell.t !== 'n' || typeof cell.v !== 'number') continue
    cell.z = SCAN_AT_FORMAT
  }
  sheet['!cols'] = COLUMN_WIDTHS.map((wch) => ({ wch }))
  const lastRow = Math.max(rows.length + 1, 1)
  sheet['!autofilter'] = { ref: `A1:R${lastRow}` }
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, SHEET_NAME)
  return book
}

async function readWorkbookRows(): Promise<Cell[][] | null> {
  try {
    const result = await Filesystem.readFile({
      path: SCAN_LIVE_LOG_PATH,
      directory: Directory.Documents,
    })
    const base64 = typeof result.data === 'string' ? result.data : ''
    if (!base64) return null
    const book = XLSX.read(base64, { type: 'base64' })
    const sheet = book.Sheets[SHEET_NAME] ?? book.Sheets[book.SheetNames[0] ?? '']
    return sheet ? rowsFromSheet(sheet) : []
  } catch {
    return null
  }
}

async function readCsvRows(): Promise<Cell[][]> {
  try {
    const result = await Filesystem.readFile({
      path: SCAN_LIVE_LOG_CSV_PATH,
      directory: Directory.Documents,
      encoding: Encoding.UTF8,
    })
    return rowsFromCsv(String(result.data ?? ''))
  } catch {
    return []
  }
}

/** Best-effort append of the command payload; never throws to the scan flow. */
export async function appendScanLiveLog(item: CreateAiScanResultRequest): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  try {
    const existing = await readWorkbookRows()
    const rows = existing ?? (await readCsvRows())
    rows.push(payloadRow(item))
    const base64 = XLSX.write(workbookFor(rows), { bookType: 'xlsx', type: 'base64' }) as string
    await Filesystem.writeFile({
      path: SCAN_LIVE_LOG_PATH,
      data: base64,
      directory: Directory.Documents,
      recursive: true,
    })
  } catch {
    // ignore disk / permission errors
  }
}
