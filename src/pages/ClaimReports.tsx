import { useEffect, useState, type FormEvent } from 'react'
import * as XLSX from 'xlsx'
import type { Order } from '../types'
import OrderDetailView from '../components/order/OrderDetailView'
import Modal from '../components/ui/Modal'
import ClaimRequestComparePanel from '../components/claim/ClaimRequestComparePanel'
import { bangkokDate, bangkokMidnight, nextCalendarDate, salesPeriodStart } from '../lib/salesPeriods'
import { claimTypeLabel, fetchClaimTypeLabelMap } from '../lib/claimTypeLabels'
import { loadClaimCompareBundle } from '../lib/claimRequestCompareLoad'
import { fetchAllSupabasePages } from '../lib/supabasePagination'
import { supabase } from '../lib/supabase'

const statuses: Record<string, string> = {
  pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว', rejected: 'ไม่อนุมัติ', draft: 'ฉบับร่าง',
}

const eventFields: Record<string, string> = {
  claim_type: 'ประเภทเคลม', claim_description: 'รายละเอียด', supporting_url: 'หลักฐาน',
  proposed_snapshot: 'รายการที่ขอเคลม', ref_snapshot: 'ข้อมูลบิลอ้างอิง',
  reviewed_at: 'เวลาพิจารณา', reviewed_by: 'ผู้พิจารณา',
  rejected_reason: 'เหตุผลที่ไม่อนุมัติ', created_claim_order_id: 'บิลเคลม',
  created_at: 'เวลาส่งคำขอ',
}

const dateTime = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'Asia/Bangkok', dateStyle: 'short', timeStyle: 'short',
})
const displayTime = (value: string | null) => value ? dateTime.format(new Date(value)) : '—'
const fieldClass = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm'

function validDate(value: string | null, fallback: string) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return fallback
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value ? value : fallback
}

type Bill = {
  id: string
  bill_no: string | null
  channel_code: string | null
  channel_order_no: string | null
  tracking_number: string | null
  status: string | null
  total_amount: number | null
}
type ClaimRow = {
  id: string
  status: string
  created_at: string
  reviewed_at: string | null
  claim_type: string
  ref_snapshot: { bill_no?: string; tracking_number?: string } | null
  original: Bill | null
  result: Bill | null
  submitter: { username: string } | null
  reviewer: { username: string } | null
}
type ClaimEvent = {
  id: number
  occurred_at: string
  previous_status: string | null
  status: string
  changed_fields: string[]
  reason: string | null
  actor: { username: string } | null
}

const originalBill = (row: ClaimRow) => row.ref_snapshot?.bill_no || row.original?.bill_no
const billColumns = 'id, bill_no, channel_code, channel_order_no, tracking_number, status, total_amount'

function ClaimBillDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const [order, setOrder] = useState<Order | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const result = await supabase.from('or_orders').select('*').eq('id', id).single()
        if (result.error) throw result.error
        if (active) setOrder(result.data as Order)
      } catch {
        if (active) setError(true)
      }
    })()
    return () => { active = false }
  }, [id])
  return (
    <Modal open onClose={onClose} stackClassName="z-[60]" contentClassName="max-w-6xl" ariaLabelledby="claim-bill-title">
      <div className="p-5">
        <h2 id="claim-bill-title" className="mb-3 font-semibold">รายละเอียดบิล {order?.bill_no}</h2>
        {order ? <OrderDetailView order={order} onClose={onClose} readOnly />
          : error ? <p role="alert" className="text-red-700">เปิดรายละเอียดบิลไม่สำเร็จ</p>
          : <p role="status">กำลังโหลดรายละเอียดบิล…</p>}
      </div>
    </Modal>
  )
}

function ClaimDetail({ row, labels, onClose }: {
  row: ClaimRow
  labels: Record<string, string>
  onClose: () => void
}) {
  const [bundle, setBundle] = useState<Awaited<ReturnType<typeof loadClaimCompareBundle>> | null>(null)
  const [events, setEvents] = useState<ClaimEvent[] | null>(null)
  const [detailError, setDetailError] = useState(false)
  const [historyError, setHistoryError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [billId, setBillId] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    loadClaimCompareBundle(supabase, row.id)
      .then((data) => { if (active) setBundle(data) })
      .catch(() => { if (active) setDetailError(true) })
    fetchAllSupabasePages<ClaimEvent>((from, to) => supabase.from('claim_request_events')
      .select('id, occurred_at, previous_status, status, changed_fields, reason, actor:us_users(username)')
      .eq('request_id', row.id).order('occurred_at').order('id').range(from, to).returns<ClaimEvent[]>())
      .then((data) => { if (active) setEvents(data) })
      .catch(() => { if (active) setHistoryError(true) })
    return () => { active = false }
  }, [row.id, attempt])

  return (
    <>
    <Modal open onClose={onClose} ariaModal={!billId} ariaLabelledby="claim-report-detail-title" contentClassName="max-w-7xl">
      <div className="space-y-4 p-6">
        <h2 id="claim-report-detail-title" className="text-lg font-bold">คำขอเคลม · {originalBill(row) || row.id}</h2>
        <div className="grid gap-3 md:grid-cols-3">
          <section className="rounded-lg bg-slate-50 p-3 text-sm">
            <h3 className="font-semibold">บิลต้นทาง · {originalBill(row) || '—'}</h3>
            <p>ช่องทาง {row.original?.channel_code || '—'} · เลขออเดอร์ {row.original?.channel_order_no || '—'}</p>
            <p>เลขพัสดุเดิม {row.ref_snapshot?.tracking_number || row.original?.tracking_number || '—'}</p>
            {row.original && <button type="button" className="mt-2 text-blue-700 hover:underline"
              onClick={() => setBillId(row.original?.id ?? null)}>เปิดบิลต้นทาง</button>}
          </section>
          <section className="rounded-lg bg-slate-50 p-3 text-sm">
            <h3 className="font-semibold">{statuses[row.status] || row.status}</h3>
            <p>ส่งโดย {row.submitter?.username || '—'} · {displayTime(row.created_at)}</p>
            <p>พิจารณาโดย {row.reviewer?.username || '—'} · {displayTime(row.reviewed_at)}</p>
          </section>
          <section className="rounded-lg bg-slate-50 p-3 text-sm">
            <h3 className="font-semibold">บิลเคลม · {row.result?.bill_no || '—'}</h3>
            {row.result && <>
              <p>สถานะบิล {row.result.status || '—'} · ยอด ฿{Number(row.result.total_amount ?? 0).toLocaleString('th-TH')}</p>
              <p>เลขพัสดุใหม่ {row.result.tracking_number || '—'}</p>
              <button type="button" className="mt-2 text-blue-700 hover:underline"
                onClick={() => setBillId(row.result?.id ?? null)}>เปิดบิลเคลม</button>
            </>}
          </section>
        </div>
        {bundle && <ClaimRequestComparePanel {...bundle} refLoading={false} claimLabels={labels} />}
        {!bundle && !detailError && <p role="status">กำลังโหลดรายละเอียด…</p>}
        {detailError && <p role="alert" className="text-red-700">โหลดรายละเอียดเปรียบเทียบบิลไม่สำเร็จ</p>}
        <section className="rounded-lg border border-gray-200 p-4 text-sm">
          <h3 className="mb-2 font-semibold">ประวัติคำขอเคลม</h3>
          {historyError ? <p role="alert" className="text-red-700">โหลดประวัติไม่สำเร็จ</p>
            : !events ? <p role="status">กำลังโหลดประวัติ…</p>
            : !events.length ? <p className="text-gray-600">ยังไม่มีประวัติเหตุการณ์ที่บันทึกไว้สำหรับคำขอนี้</p>
            : <ol className="space-y-3">
              {events.map((event) => (
                <li key={event.id} className="border-l-2 border-blue-200 pl-3">
                  <p className="font-medium">{!event.previous_status ? (event.changed_fields.includes('reviewed_at') ? 'ผลพิจารณา · ' : 'สร้างคำขอ · ') : event.previous_status !== event.status
                    ? `${statuses[event.previous_status] || event.previous_status} → ` : 'แก้ไขคำขอ · '}
                    {statuses[event.status] || event.status}</p>
                  <p>{displayTime(event.occurred_at)} · {event.actor?.username || 'ไม่ระบุผู้ดำเนินการ'}</p>
                  <p>{event.changed_fields.flatMap((field) => eventFields[field] ? [eventFields[field]] : []).join(', ')}</p>
                  {event.reason && <p className="whitespace-pre-wrap">{event.reason}</p>}
                </li>
              ))}
            </ol>}
        </section>
        {(detailError || historyError) && <button type="button" className={fieldClass}
          onClick={() => { setDetailError(false); setHistoryError(false); setAttempt(attempt + 1) }}>ลองโหลดใหม่</button>}
      </div>
    </Modal>
    {billId && <ClaimBillDetail key={billId} id={billId} onClose={() => setBillId(null)} />}
    </>
  )
}

export default function ClaimReports({ initialFrom, initialTo }: { initialFrom: string | null; initialTo: string | null }) {
  const today = bangkokDate()
  const initialEnd = validDate(initialTo, today)
  const initialStart = validDate(initialFrom, salesPeriodStart('month', initialEnd))
  const [dateFrom, setDateFrom] = useState(initialStart <= initialEnd ? initialStart : initialEnd)
  const [dateTo, setDateTo] = useState(initialEnd)
  const [query, setQuery] = useState(() => ({ from: dateFrom, to: dateTo }))
  const [rows, setRows] = useState<ClaimRow[] | null>(null)
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [loadError, setLoadError] = useState('')
  const [dateError, setDateError] = useState('')
  const [status, setStatus] = useState('')
  const [type, setType] = useState('')
  const [channel, setChannel] = useState('')
  const [search, setSearch] = useState('')
  const [view, setView] = useState<'overview' | 'list'>('overview')
  const [selected, setSelected] = useState<ClaimRow | null>(null)
  const [page, setPage] = useState(0)
  const pageSize = 50

  useEffect(() => {
    let active = true
    fetchClaimTypeLabelMap().then((data) => { if (active) setLabels(data) })
    return () => { active = false }
  }, [])

  useEffect(() => {
    let active = true
    fetchAllSupabasePages<ClaimRow>((from, to) => supabase.from('or_claim_requests')
      .select(`id, status, created_at, reviewed_at, claim_type, ref_snapshot,
        original:or_orders!or_claim_requests_ref_order_id_fkey(${billColumns}),
        result:or_orders!or_claim_requests_created_claim_order_id_fkey(${billColumns}),
        submitter:us_users!or_claim_requests_submitted_by_fkey(username),
        reviewer:us_users!or_claim_requests_reviewed_by_fkey(username)`)
      .neq('status', 'draft')
      .gte('created_at', bangkokMidnight(query.from))
      .lt('created_at', bangkokMidnight(nextCalendarDate(query.to)))
      .order('created_at', { ascending: false }).order('id')
      .range(from, to).returns<ClaimRow[]>())
      .then((data) => { if (active) setRows(data) })
      .catch(() => { if (active) setLoadError('โหลดรายงานเคลมไม่สำเร็จ กรุณาค้นหาอีกครั้ง') })
    return () => { active = false }
  }, [query])

  function reload(event: FormEvent) {
    event.preventDefault()
    if (dateFrom > dateTo) {
      setDateError('วันที่เริ่มต้นต้องไม่เกินวันที่สิ้นสุด')
      return
    }
    setDateError('')
    setLoadError('')
    setRows(null)
    setPage(0)
    setQuery({ from: dateFrom, to: dateTo })
  }

  const needle = search.trim().toLowerCase()
  const matching = (rows ?? []).filter((row) =>
    (!type || row.claim_type === type)
    && (!channel || row.original?.channel_code === channel)
    && (!needle || [originalBill(row), row.original?.bill_no, row.result?.bill_no, row.original?.channel_order_no]
      .some((value) => value?.toLowerCase().includes(needle))))
  const filtered = matching.filter((row) => !status || row.status === status)
  const listed = status === 'pending' ? [...filtered].reverse() : filtered
  const types = [...new Set([type, ...Object.keys(labels), ...(rows ?? []).map((row) => row.claim_type)])].filter(Boolean).sort()
  const channels = [...new Set([channel, ...(rows ?? []).map((row) => row.original?.channel_code ?? '')])].filter(Boolean).sort()
  const breakdown = (keyFor: (row: ClaimRow) => string) => {
    const counts = new Map<string, number>()
    for (const row of filtered) {
      const key = keyFor(row)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }
  const daily = [...breakdown((row) => bangkokDate(new Date(row.created_at)))].sort(([a], [b]) => b.localeCompare(a))
  const byType = [...breakdown((row) => row.claim_type)].sort(([, a], [, b]) => b - a)
  const headers = ['วันที่ส่งคำขอ', 'บิลต้นทาง', 'บิลเคลม', 'ช่องทาง', 'ประเภทเคลม', 'ผู้ส่งคำขอ', 'สถานะ', 'วันที่พิจารณา']
  const rowCells = (row: ClaimRow) => [
    displayTime(row.created_at), originalBill(row), row.result?.bill_no, row.original?.channel_code,
    claimTypeLabel(labels, row.claim_type), row.submitter?.username,
    statuses[row.status] || row.status, displayTime(row.reviewed_at),
  ]

  function exportExcel() {
    const workbook = XLSX.utils.book_new()
    const sheet = XLSX.utils.aoa_to_sheet([headers, ...listed.map(rowCells)])
    XLSX.utils.book_append_sheet(workbook, sheet, 'รายการเคลม')
    XLSX.writeFile(workbook, `รายงานเคลม_${query.from}_${query.to}.xlsx`)
  }

  return (
    <div className="flex min-h-full flex-col gap-4 py-4">
      <form onSubmit={reload} className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-4">
        <label className="grid gap-1 text-sm">ตั้งแต่วันที่ส่งคำขอ
          <input required type="date" className={fieldClass} value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">ถึงวันที่
          <input required type="date" className={fieldClass} value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
        </label>
        <label className="grid gap-1 text-sm">สถานะ
          <select className={fieldClass} value={status} onChange={(event) => { setStatus(event.target.value); setPage(0) }}>
            <option value="">ทั้งหมด</option>
            {['pending', 'approved', 'rejected'].map((key) => <option key={key} value={key}>{statuses[key]}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">ประเภทเคลม
          <select className={fieldClass} value={type} onChange={(event) => { setType(event.target.value); setPage(0) }}>
            <option value="">ทั้งหมด</option>
            {types.map((key) => <option key={key} value={key}>{claimTypeLabel(labels, key)}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">ช่องทางขาย
          <select className={fieldClass} value={channel} onChange={(event) => { setChannel(event.target.value); setPage(0) }}>
            <option value="">ทั้งหมด</option>
            {channels.map((key) => <option key={key}>{key}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">เลขบิล / เลขออเดอร์
          <input type="search" className={fieldClass} value={search} onChange={(event) => { setSearch(event.target.value); setPage(0); setView('list') }} />
        </label>
        <button className="rounded-lg bg-blue-600 px-4 py-2 text-sm text-white">ค้นหา</button>
        <button type="button" disabled={!listed.length} onClick={exportExcel}
          className="rounded-lg bg-emerald-700 px-4 py-2 text-sm text-white disabled:opacity-50">Export Excel</button>
        {dateError && <p role="alert" className="w-full text-sm text-red-700">{dateError}</p>}
      </form>
      {loadError ? <p role="alert" className="text-red-700">{loadError}</p>
        : !rows ? <p role="status" className="py-8 text-center text-gray-600">กำลังโหลดรายการเคลม…</p>
        : <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {['', 'pending', 'approved', 'rejected'].map((key) => (
              <button key={key} type="button" onClick={() => { setStatus(key); setPage(0); setView('list') }}
                className={`rounded-xl border bg-white p-4 text-left hover:border-blue-400 ${status === key ? 'border-blue-400' : 'border-gray-200'}`}>
                <span className="block text-sm text-gray-600">{key ? statuses[key] : 'คำขอทั้งหมด'}</span>
                <strong className="text-2xl">{(key ? matching.filter((row) => row.status === key).length : matching.length).toLocaleString('th-TH')}</strong>
              </button>
            ))}
          </div>
          <div className="flex-1 rounded-xl border border-gray-200 bg-white">
            <div className="flex gap-2 border-b border-gray-200 px-3" role="group" aria-label="มุมมองรายงานเคลม">
              {(['overview', 'list'] as const).map((key) => (
                <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}
                  className={`border-b-2 px-3 py-3 text-sm ${view === key ? 'border-blue-600 text-blue-700' : 'border-transparent text-gray-600'}`}>
                  {key === 'overview' ? 'ภาพรวม' : 'รายการเคลม'}
                </button>
              ))}
            </div>
            {!filtered.length ? <p className="p-6 text-center text-gray-600">ไม่พบรายการเคลมตามตัวกรอง</p>
              : view === 'overview' ? <div className="grid gap-6 p-4 md:grid-cols-2">
                <section>
                  <h3 className="mb-3 font-semibold">ประเภทเคลม</h3>
                  <ul className="space-y-2">
                    {byType.map(([key, count]) => <li key={key}>
                      <div className="flex justify-between gap-3 text-sm"><span>{claimTypeLabel(labels, key)}</span><strong>{count}</strong></div>
                      <progress aria-label={claimTypeLabel(labels, key)} className="h-2 w-full accent-blue-600" max={filtered.length} value={count} />
                    </li>)}
                  </ul>
                </section>
                <section>
                  <h3 className="mb-3 font-semibold">คำขอรายวัน</h3>
                  <ul className="space-y-2">
                    {daily.map(([date, count]) => <li key={date} className="flex justify-between border-b border-gray-100 pb-2 text-sm">
                      <time dateTime={date}>{date.split('-').reverse().join('/')}</time><strong>{count}</strong>
                    </li>)}
                  </ul>
                </section>
              </div>
              : <>
                <div className="overflow-x-auto">
                  <table className="w-full whitespace-nowrap text-left text-sm">
                    <thead className="bg-slate-50"><tr>{headers.map((header) => <th key={header} scope="col" className="px-4 py-3">{header}</th>)}</tr></thead>
                    <tbody>
                      {listed.slice(page * pageSize, (page + 1) * pageSize).map((row) => (
                        <tr key={row.id} className="border-t border-gray-100 hover:bg-blue-50/50">
                          {rowCells(row).map((cell, index) => <td key={headers[index]} className="px-4 py-2.5">
                            {index === 1 ? <button type="button" onClick={() => setSelected(row)}
                              className="font-semibold text-blue-700 hover:underline">{cell || 'เปิดคำขอเคลม'}</button> : cell || '—'}
                          </td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {listed.length > pageSize && <div className="flex items-center justify-end gap-3 border-t border-gray-200 p-3 text-sm">
                  <button type="button" className={fieldClass} disabled={!page} onClick={() => setPage(page - 1)}>ก่อนหน้า</button>
                  <span>{page * pageSize + 1}–{Math.min((page + 1) * pageSize, listed.length)} / {listed.length}</span>
                  <button type="button" className={fieldClass} disabled={(page + 1) * pageSize >= listed.length}
                    onClick={() => setPage(page + 1)}>ถัดไป</button>
                </div>}
              </>}
          </div>
        </>}
      {selected && <ClaimDetail key={selected.id} row={selected} labels={labels} onClose={() => setSelected(null)} />}
    </div>
  )
}
