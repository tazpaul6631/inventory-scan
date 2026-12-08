import dayjs from 'dayjs'

export function formatDateTime(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—'
  const parsed = typeof value === 'number' ? value : Date.parse(value)
  if (!parsed) return '—'
  return dayjs(parsed).format('DD/MM/YYYY HH:mm:ss')
}


function stripMarks(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
}

/** AIM/GS1 symbology id at the start of a scan, e.g. ]C1 ]Q3 ]d2. */
const AIM_PREFIX = /^\][A-Za-z]\d/

/** Same vat key for typed input, wedge, html5, and ML Kit scans. */
export function normalizeVatNo(value: string): string {
  const stripped = value
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(AIM_PREFIX, '')
    .trim()
  return stripped.toUpperCase()
}

export function personInitials(name: string): string {
  const words = stripMarks(name).trim().split(/\s+/).filter(Boolean)
  if (!words.length) return '?'
  const first = words[0][0] ?? ''
  if (words.length === 1) return first.toUpperCase()
  const last = words[words.length - 1][0] ?? ''
  return `${first}${last}`.toUpperCase()
}

