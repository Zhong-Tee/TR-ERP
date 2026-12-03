export const salesPeriods = [
  { key: 'day', label: 'วันนี้', goalLabel: 'เป้ารายวัน' },
  { key: 'month', label: 'เดือนนี้', goalLabel: 'เป้ารายเดือน' },
  { key: 'year', label: 'ปีนี้', goalLabel: 'เป้ารายปี' },
] as const

export type SalesPeriod = (typeof salesPeriods)[number]['key']

export function bangkokDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date)
  const get = (type: string) => parts.find((part) => part.type === type)?.value
  return `${get('year')}-${get('month')}-${get('day')}`
}

export function salesPeriodStart(period: SalesPeriod, date: string) {
  if (period === 'year') return `${date.slice(0, 4)}-01-01`
  if (period === 'month') return `${date.slice(0, 7)}-01`
  return date
}

export function nextCalendarDate(date: string) {
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  return next.toISOString().slice(0, 10)
}

export function bangkokMidnight(date: string) {
  return `${date}T00:00:00+07:00`
}

export function formatPercent(numerator: number, denominator: number) {
  return denominator > 0
    ? (numerator / denominator).toLocaleString('th-TH', { style: 'percent', maximumFractionDigits: 2 })
    : '—'
}
