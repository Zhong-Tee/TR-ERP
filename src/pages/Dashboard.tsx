import { useEffect, useState, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import { useAuthContext } from '../contexts/AuthContext'
import SalesTargetModal from '../components/dashboard/SalesTargetModal'
import { bangkokDate, bangkokMidnight, formatPercent, nextCalendarDate, salesPeriods, salesPeriodStart, type SalesPeriod } from '../lib/salesPeriods'
import { supabase } from '../lib/supabase'
import { fetchAllSupabasePagesResult } from '../lib/supabasePagination'
import {
  FiPackage,
  FiCheckCircle,
  FiTruck,
  FiDollarSign,
  FiAlertCircle,
  FiShoppingBag,
  FiArchive,
  FiBarChart2,
  FiRefreshCw,
  FiClipboard,
} from 'react-icons/fi'

interface OrderRow {
  status: string
  total_amount: number
  channel_code: string
}

interface TopOrder {
  id: string
  bill_no: string
  status: string
  total_amount: number
  channel_code: string
  customer_name: string
}

const REFRESH_INTERVAL_MS = 5 * 60 * 1000

function summarizeDashboard(
  orders: OrderRow[],
  products: { product_category: string | null }[],
  issues: { status: string }[],
  orderItems: { product_name: string; quantity: number }[],
) {
  const statuses = new Map<string, number>()
  const channels = new Map<string, { count: number; revenue: number }>()
  let totalRevenue = 0
  let billCount = 0
  for (const order of orders) {
    statuses.set(order.status, (statuses.get(order.status) ?? 0) + 1)
    if (order.status === 'ยกเลิก') continue
    const revenue = Number(order.total_amount) || 0
    const channel = order.channel_code || 'N/A'
    const totals = channels.get(channel) ?? { count: 0, revenue: 0 }
    totals.count += 1
    totals.revenue += revenue
    channels.set(channel, totals)
    totalRevenue += revenue
    billCount += 1
  }

  const categories = new Map<string, number>()
  for (const product of products) {
    const category = product.product_category || 'ไม่ระบุ'
    categories.set(category, (categories.get(category) ?? 0) + 1)
  }
  const quantities = new Map<string, number>()
  for (const item of orderItems) {
    const name = item.product_name || 'ไม่ระบุ'
    quantities.set(name, (quantities.get(name) ?? 0) + (Number(item.quantity) || 0))
  }
  const byCount = (a: [string, number], b: [string, number]) => b[1] - a[1]
  const countStatus = (statusesToCount: string[]) => statusesToCount.reduce(
    (total, status) => total + (statuses.get(status) ?? 0), 0,
  )

  return {
    stats: {
      totalOrders: orders.length,
      totalRevenue,
      shipped: statuses.get('จัดส่งแล้ว') ?? 0,
      pending: countStatus(['รอลงข้อมูล', 'รอตรวจคำสั่งซื้อ', 'ลงข้อมูลเสร็จสิ้น']),
      production: countStatus(['ใบสั่งงาน', 'ย้ายจากใบงาน', 'ใบงานกำลังผลิต']),
      cancelled: statuses.get('ยกเลิก') ?? 0,
      totalProducts: products.length,
      openIssues: issues.filter((issue) => issue.status === 'On').length,
      avgOrderValue: billCount ? totalRevenue / billCount : 0,
    },
    statusBreakdown: [...statuses].sort(byCount),
    channelBreakdown: [...channels].sort((a, b) => b[1].revenue - a[1].revenue).slice(0, 8),
    categoryBreakdown: [...categories].sort(byCount),
    totalCategoryProducts: products.length,
    topSellingProducts: [...quantities].sort(byCount).slice(0, 10),
  }
}

type DashboardSnapshot = ReturnType<typeof summarizeDashboard> & {
  topOrders: TopOrder[]
  claimCount: number | null
  loadedAt: number
}

type RangeState = {
  data?: DashboardSnapshot
  loading?: boolean
  error?: string
}

const STATUS_COLORS: Record<string, string> = {
  'รอลงข้อมูล': 'bg-yellow-100 text-yellow-700',
  'รอตรวจคำสั่งซื้อ': 'bg-orange-100 text-orange-700',
  'ลงข้อมูลเสร็จสิ้น': 'bg-blue-100 text-blue-700',
  'ลงข้อมูลผิด': 'bg-red-100 text-red-700',
  'ตรวจสอบไม่ผ่าน': 'bg-rose-100 text-rose-700',
  'ตรวจสอบไม่สำเร็จ': 'bg-pink-100 text-pink-700',
  'ตรวจสอบแล้ว': 'bg-indigo-100 text-indigo-700',
  'รอออกแบบ': 'bg-violet-100 text-violet-700',
  'ไม่ต้องออกแบบ': 'bg-slate-100 text-slate-700',
  'ออกแบบแล้ว': 'bg-fuchsia-100 text-fuchsia-700',
  'รอคอนเฟิร์ม': 'bg-purple-100 text-purple-700',
  'คอนเฟิร์มแล้ว': 'bg-cyan-100 text-cyan-700',
  'เสร็จสิ้น': 'bg-lime-100 text-lime-700',
  'ย้ายจากใบงาน': 'bg-cyan-100 text-cyan-700',
  'ใบสั่งงาน': 'bg-teal-100 text-teal-700',
  'ใบงานกำลังผลิต': 'bg-amber-100 text-amber-700',
  'จัดส่งแล้ว': 'bg-green-100 text-green-700',
  'ยกเลิก': 'bg-red-100 text-red-700',
}

function formatCurrency(n: number) {
  return '฿' + n.toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 0 })
}

export default function Dashboard() {
  const { user } = useAuthContext()
  const [period, setPeriod] = useState<SalesPeriod>('month')
  const [today, setToday] = useState(bangkokDate)

  useEffect(() => {
    const interval = setInterval(() => setToday(bangkokDate()), 60_000)
    return () => clearInterval(interval)
  }, [])

  return <DashboardContent key={`${user?.id}/${user?.role}/${today}`} today={today} period={period}
    onSelectPeriod={(next) => { setToday(bangkokDate()); setPeriod(next) }} />
}

function DashboardContent({ today, period, onSelectPeriod }: {
  today: string
  period: SalesPeriod
  onSelectPeriod: (period: SalesPeriod) => void
}) {
  const { user } = useAuthContext()
  const [ranges, setRanges] = useState<Record<string, RangeState>>({})
  const [goals, setGoals] = useState<Partial<Record<SalesPeriod, number>> | null>(null)
  const [targetModalOpen, setTargetModalOpen] = useState(false)
  const requests = useRef(new Map<string, AbortController>())
  const targetRequest = useRef<AbortController | null>(null)
  const dateFrom = salesPeriodStart(period, today)
  const { data, loading, error: loadError } = ranges[dateFrom] ?? {}
  const lastLoaded = data ? new Date(data.loadedAt) : null
  const goal = Number(goals?.[period]) || 0
  const canEditTarget = user?.role === 'admin' || user?.role === 'superadmin'
  const canOpenReport = canEditTarget || user?.role === 'sales-tr'

  const refreshGoals = useCallback(async () => {
    targetRequest.current?.abort()
    const request = new AbortController()
    targetRequest.current = request
    try {
      const latestGoals = await Promise.all(salesPeriods.map(async ({ key }) => {
        const { data: row, error } = await supabase.from('sales_targets').select('amount')
          .eq('period', key)
          .lte('period_start', today)
          .order('period_start', { ascending: false })
          .limit(1)
          .abortSignal(request.signal)
          .maybeSingle()
        if (error) throw error
        return [key, row?.amount] as const
      }))
      if (!request.signal.aborted) setGoals(Object.fromEntries(latestGoals))
    } catch (error) {
      if (!request.signal.aborted) console.error('Dashboard targets load failed:', error)
    }
  }, [today])

  const loadData = useCallback(async (dateFrom: string) => {
    const pending = requests.current
    if (pending.has(dateFrom)) return
    const request = new AbortController()
    const { signal } = request
    pending.set(dateFrom, request)
    setRanges((previous) => ({ ...previous, [dateFrom]: { data: previous[dateFrom]?.data, loading: true } }))

    try {
      const [ordersRes, topOrdersRes, productsRes, issuesRes, itemsRes, claimsRes] = await Promise.all([
        fetchAllSupabasePagesResult((from, to) => supabase
          .from('or_orders')
          .select('status, total_amount, channel_code')
          .gte('entry_date', dateFrom)
          .lte('entry_date', today)
          .order('id', { ascending: true })
          .range(from, to).abortSignal(signal)),
        // Top 10 revenue orders (small, specific query)
        supabase
          .from('or_orders')
          .select('id, bill_no, status, total_amount, channel_code, customer_name')
          .neq('status', 'ยกเลิก')
          .gte('entry_date', dateFrom)
          .lte('entry_date', today)
          .order('total_amount', { ascending: false })
          .limit(10).abortSignal(signal),
        fetchAllSupabasePagesResult((from, to) => supabase
          .from('pr_products')
          .select('product_category')
          .eq('is_active', true)
          .order('id', { ascending: true })
          .range(from, to).abortSignal(signal)),
        supabase
          .from('or_issues')
          .select('status').abortSignal(signal),
        fetchAllSupabasePagesResult((from, to) => supabase
          .from('or_order_items')
          .select('product_name, quantity, or_orders!inner(entry_date)')
          .gte('or_orders.entry_date', dateFrom)
          .lte('or_orders.entry_date', today)
          .order('id', { ascending: true })
          .range(from, to).abortSignal(signal)),
        supabase.from('or_claim_requests').select('id', { count: 'exact', head: true })
          .neq('status', 'draft')
          .gte('created_at', bangkokMidnight(dateFrom))
          .lt('created_at', bangkokMidnight(nextCalendarDate(today))).abortSignal(signal),
      ])
      if (signal.aborted) return
      const failed = [ordersRes, topOrdersRes, productsRes, issuesRes, itemsRes].find((result) => result.error)
      if (failed?.error) throw failed.error
      const summary = summarizeDashboard(ordersRes.data ?? [], productsRes.data ?? [], issuesRes.data ?? [], itemsRes.data ?? [])
      const snapshot = {
        ...summary,
        topOrders: topOrdersRes.data ?? [],
        claimCount: claimsRes.error ? null : claimsRes.count,
        loadedAt: Date.now(),
      }
      setRanges((previous) => ({ ...previous, [dateFrom]: { data: snapshot } }))
    } catch (error) {
      if (signal.aborted) return
      console.error('Dashboard load failed:', error)
      setRanges((previous) => ({
        ...previous,
        [dateFrom]: { data: previous[dateFrom]?.data, error: 'โหลดข้อมูล Dashboard ไม่สำเร็จ กรุณารีเฟรชอีกครั้ง' },
      }))
    } finally {
      if (pending.get(dateFrom) === request) pending.delete(dateFrom)
    }
  }, [today])

  useEffect(() => {
    const pending = requests.current
    return () => {
      for (const request of pending.values()) request.abort()
      pending.clear()
      targetRequest.current?.abort()
    }
  }, [])

  useEffect(() => {
    void refreshGoals()
  }, [refreshGoals])

  const loadedAt = data?.loadedAt
  useEffect(() => {
    if (!loadedAt || Date.now() - loadedAt >= REFRESH_INTERVAL_MS) void loadData(dateFrom)
  }, [dateFrom, loadedAt, loadData])

  useEffect(() => {
    const interval = setInterval(() => {
      if (document.hidden) return
      void loadData(dateFrom)
      void refreshGoals()
    }, REFRESH_INTERVAL_MS)
    return () => clearInterval(interval)
  }, [dateFrom, loadData, refreshGoals])

  const CATEGORY_COLORS = ['#3B82F6', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6', '#EC4899', '#6366F1', '#14B8A6']

  const controls = (
    <div className="flex flex-wrap items-center justify-end gap-3">
      <div className="mr-auto flex flex-wrap gap-2" role="group" aria-label="ช่วงเวลา Dashboard">
        {salesPeriods.map(({ key, label }) => (
          <button key={key} type="button" aria-pressed={period === key} onClick={() => onSelectPeriod(key)}
            className={`rounded-lg px-4 py-2 text-sm font-medium ${period === key ? 'bg-blue-600 text-white' : 'bg-white border border-gray-200 text-gray-700'}`}>
            {label}
          </button>
        ))}
      </div>
      {canEditTarget && (
        <button type="button" disabled={!goals || !data} onClick={() => setTargetModalOpen(true)}
          className="rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-sm font-medium text-blue-700 disabled:opacity-50">
          ตั้งเป้ายอดขาย
        </button>
      )}
      {lastLoaded && (
        <span className="text-sm text-gray-400">
          อัปเดตล่าสุด: {lastLoaded.toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok' })}
        </span>
      )}
      <button
        onClick={() => { void loadData(dateFrom); void refreshGoals() }}
        disabled={loading}
        className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-600 bg-white border border-gray-200 rounded-lg hover:bg-gray-50 transition-colors disabled:opacity-50 shadow-sm"
      >
        <FiRefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        รีเฟรช
      </button>
    </div>
  )

  if (!data) {
    return (
      <div className="space-y-6 pt-4">
        {controls}
        {loadError ? <p role="alert" className="text-sm text-red-700">{loadError}</p>
          : <div role="status" className="py-12 text-center text-gray-500">กำลังโหลดข้อมูล…</div>}
      </div>
    )
  }

  const { stats, claimCount, topOrders, statusBreakdown, channelBreakdown, categoryBreakdown,
    totalCategoryProducts, topSellingProducts } = data

  return (
    <div className="space-y-6 pt-4">
      {controls}
      {loadError && <p role="alert" className="text-sm text-red-700">{loadError}</p>}
      {/* Summary Cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-blue-100 flex items-center justify-center text-blue-600">
            <FiPackage className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm text-gray-500 font-medium">ออเดอร์ทั้งหมด</div>
            <div className="text-2xl font-black text-gray-900">{stats.totalOrders.toLocaleString()}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-green-100 flex items-center justify-center text-green-600">
            <FiDollarSign className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-sm text-gray-500 font-medium">ยอดขายรวม</div>
            <div className="text-2xl font-black text-gray-900">{formatCurrency(stats.totalRevenue)}</div>
            {goal > 0 ? (
              <>
                <div className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
                  <strong className="text-lg font-bold leading-none tabular-nums text-emerald-700">
                    {formatPercent(stats.totalRevenue, goal)}
                  </strong>
                  <span className="text-xs text-gray-600">
                    ของเป้า {goal.toLocaleString('th-TH', { style: 'currency', currency: 'THB', maximumFractionDigits: 2 })}
                  </span>
                </div>
                <progress
                  className="mt-2 block h-2 w-full appearance-none overflow-hidden rounded-full bg-emerald-100 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-emerald-500 [&::-webkit-progress-bar]:bg-emerald-100 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-emerald-500"
                  aria-label="ความคืบหน้าเป้ายอดขาย"
                  max={goal}
                  value={Math.min(goal, Math.max(0, stats.totalRevenue))}
                />
              </>
            ) : (
              <div className="text-xs font-semibold text-gray-600">
                {goals === null ? 'โหลดเป้ายอดขายไม่สำเร็จ' : 'ยังไม่ได้ตั้งเป้ายอดขาย'}
              </div>
            )}
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-emerald-100 flex items-center justify-center text-emerald-600">
            <FiTruck className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm text-gray-500 font-medium">จัดส่งแล้ว</div>
            <div className="text-2xl font-black text-gray-900">{stats.shipped.toLocaleString()}</div>
            <div className="text-xs text-emerald-600 font-semibold">{stats.totalOrders > 0 ? ((stats.shipped / stats.totalOrders) * 100).toFixed(1) : 0}%</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-600">
            <FiAlertCircle className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-medium text-gray-500">รอดำเนินการ</div>
            <div className="text-2xl font-black text-gray-900">{stats.pending.toLocaleString()}</div>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-orange-100 text-orange-600">
            <FiAlertCircle className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-medium text-gray-500">Issue เปิดอยู่</div>
            <div className="text-2xl font-black text-gray-900">{stats.openIssues.toLocaleString()}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-indigo-100 flex items-center justify-center text-indigo-600">
            <FiCheckCircle className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm text-gray-500 font-medium">กำลังผลิต</div>
            <div className="text-2xl font-black text-gray-900">{stats.production.toLocaleString()}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-red-100 flex items-center justify-center text-red-600">
            <FiShoppingBag className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm text-gray-500 font-medium">ยกเลิก</div>
            <div className="text-2xl font-black text-gray-900">{stats.cancelled.toLocaleString()}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-purple-100 flex items-center justify-center text-purple-600">
            <FiArchive className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm text-gray-500 font-medium">สินค้าในระบบ</div>
            <div className="text-2xl font-black text-gray-900">{stats.totalProducts.toLocaleString()}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="h-9 w-9 shrink-0 sm:h-11 sm:w-11 rounded-xl bg-teal-100 flex items-center justify-center text-teal-600">
            <FiBarChart2 className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm text-gray-500 font-medium">ยอดเฉลี่ย/บิล</div>
            <div className="text-2xl font-black text-gray-900">{formatCurrency(Math.round(stats.avgOrderValue))}</div>
          </div>
        </div>

        <div className="flex min-w-0 items-center gap-2 rounded-2xl border border-gray-200 bg-white p-3 shadow-sm sm:gap-3 sm:p-4">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-100 text-sky-700 sm:h-11 sm:w-11">
            <FiClipboard className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-medium text-gray-500">คำขอเคลม</div>
            <div className="text-2xl font-black text-gray-900">{claimCount?.toLocaleString('th-TH') ?? '—'}</div>
            <div className="text-xs text-gray-600">
              {claimCount === null ? 'โหลดจำนวนเคลมไม่สำเร็จ' : stats.totalOrders
                ? `${formatPercent(claimCount, stats.totalOrders)} ของออเดอร์ในช่วงนี้`
                : 'ไม่มีออเดอร์สำหรับคำนวณ %'}
            </div>
            {canOpenReport && <Link className="mt-1 inline-block text-xs font-medium text-blue-700 hover:underline"
              to={`/sales-reports?tab=claims&from=${dateFrom}&to=${today}`}>ดูรายงานเคลม</Link>}
          </div>
        </div>
      </div>
      {/* Middle section: Status breakdown + Channel sales */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Status Breakdown */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm">
          <h3 className="text-lg font-bold text-gray-900 mb-4">สถานะออเดอร์</h3>
          <div className="space-y-3">
            {statusBreakdown.map(([status, count]) => {
              const pct = stats.totalOrders > 0 ? (count / stats.totalOrders) * 100 : 0
              return (
                <div key={status}>
                  <div className="flex items-center justify-between mb-1">
                    <span className={`px-2.5 py-1 rounded-lg text-xs font-bold ${STATUS_COLORS[status] || 'bg-gray-100 text-gray-700'}`}>
                      {status}
                    </span>
                    <span className="text-sm font-semibold text-gray-700">{count.toLocaleString()}</span>
                  </div>
                  <div className="w-full bg-gray-100 rounded-full h-2">
                    <div
                      className="h-2 rounded-full bg-blue-500 transition-all"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        {/* Channel Sales */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm">
          <h3 className="text-lg font-bold text-gray-900 mb-4">ยอดขายตามช่องทาง</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-blue-600 text-white">
                  <th className="p-3 text-left font-semibold rounded-tl-xl">ช่องทาง</th>
                  <th className="p-3 text-center font-semibold">จำนวนบิล</th>
                  <th className="p-3 text-right font-semibold rounded-tr-xl">ยอดขาย</th>
                </tr>
              </thead>
              <tbody>
                {channelBreakdown.map(([ch, data], idx) => (
                  <tr key={ch} className={`border-b border-gray-200 hover:bg-blue-50 transition-colors ${idx % 2 === 0 ? 'bg-white' : 'bg-gray-50'}`}>
                    <td className="p-3 font-semibold text-gray-900">{ch}</td>
                    <td className="p-3 text-center text-gray-700">{data.count.toLocaleString()}</td>
                    <td className="p-3 text-right font-bold text-green-600">{formatCurrency(data.revenue)}</td>
                  </tr>
                ))}
                {channelBreakdown.length === 0 && (
                  <tr>
                    <td colSpan={3} className="p-6 text-center text-gray-400">ไม่มีข้อมูล</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Bottom section: Product categories + Top Revenue Orders */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Product Categories */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm">
          <h3 className="text-lg font-bold text-gray-900 mb-4">หมวดหมู่สินค้า</h3>
          <div className="flex items-center gap-6">
            <div className="relative w-32 h-32 flex-shrink-0">
              <svg viewBox="0 0 36 36" className="w-32 h-32 -rotate-90">
                {(() => {
                  let offset = 0
                  return categoryBreakdown.map(([cat, count], i) => {
                    const pct = totalCategoryProducts > 0 ? (count / totalCategoryProducts) * 100 : 0
                    const dashArray = `${pct} ${100 - pct}`
                    const el = (
                      <circle
                        key={cat}
                        cx="18"
                        cy="18"
                        r="15.915"
                        fill="none"
                        stroke={CATEGORY_COLORS[i % CATEGORY_COLORS.length]}
                        strokeWidth="3.5"
                        strokeDasharray={dashArray}
                        strokeDashoffset={`-${offset}`}
                      />
                    )
                    offset += pct
                    return el
                  })
                })()}
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <div className="text-xs text-gray-500">รวม</div>
                <div className="text-xl font-black text-gray-900">{totalCategoryProducts}</div>
              </div>
            </div>
            <div className="flex-1 space-y-2">
              {categoryBreakdown.map(([cat, count], i) => (
                <div key={cat} className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-3 h-3 rounded-full flex-shrink-0" style={{ backgroundColor: CATEGORY_COLORS[i % CATEGORY_COLORS.length] }} />
                    <span className="text-sm text-gray-700 truncate max-w-[120px]">{cat}</span>
                  </div>
                  <span className="text-sm font-bold text-gray-900">{count} <span className="text-gray-500 font-medium">รายการ</span></span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Top Revenue Orders */}
        <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm">
          <h3 className="text-lg font-bold text-gray-900 mb-4">อันดับออเดอร์ยอดขายสูงสุด</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-blue-600 text-white">
                  <th className="p-2.5 text-center font-semibold rounded-tl-xl w-12">#</th>
                  <th className="p-2.5 text-left font-semibold">ลูกค้า</th>
                  <th className="p-2.5 text-left font-semibold">ช่องทาง</th>
                  <th className="p-2.5 text-right font-semibold">ยอด</th>
                  <th className="p-2.5 text-center font-semibold rounded-tr-xl">สถานะ</th>
                </tr>
              </thead>
              <tbody>
                {topOrders.map((o, idx) => (
                  <tr key={o.id} className={`border-b border-gray-200 hover:bg-blue-50 transition-colors ${idx % 2 === 0 ? 'bg-white' : 'bg-gray-50'}`}>
                    <td className="p-2.5 text-center">
                      {idx < 3 ? (
                        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-xs font-bold text-white ${
                          idx === 0 ? 'bg-yellow-500' : idx === 1 ? 'bg-gray-400' : 'bg-amber-700'
                        }`}>
                          {idx + 1}
                        </span>
                      ) : (
                        <span className="text-gray-500 font-semibold">{idx + 1}</span>
                      )}
                    </td>
                    <td className="p-2.5">
                      <div className="font-medium text-gray-900 truncate max-w-[140px]">{o.customer_name || '-'}</div>
                      <div className="text-xs text-gray-400">{o.bill_no}</div>
                    </td>
                    <td className="p-2.5 text-gray-600 font-medium">{o.channel_code}</td>
                    <td className="p-2.5 text-right font-bold text-green-600">{formatCurrency(Number(o.total_amount) || 0)}</td>
                    <td className="p-2.5 text-center">
                      <span className={`inline-flex px-2 py-1 rounded-lg text-[11px] font-bold ${STATUS_COLORS[o.status] || 'bg-gray-100 text-gray-700'}`}>
                        {o.status}
                      </span>
                    </td>
                  </tr>
                ))}
                {topOrders.length === 0 && (
                  <tr>
                    <td colSpan={5} className="p-6 text-center text-gray-400">ไม่มีข้อมูล</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Top Selling Products */}
      <div className="bg-white rounded-2xl border border-gray-200 p-6 shadow-sm">
        <h3 className="text-lg font-bold text-gray-900 mb-4">สินค้าขายดี</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-blue-600 text-white">
                <th className="p-3 text-center font-semibold rounded-tl-xl w-16">ลำดับ</th>
                <th className="p-3 text-left font-semibold">ชื่อสินค้า</th>
                <th className="p-3 text-center font-semibold w-32">จำนวนขาย</th>
                <th className="p-3 text-left font-semibold rounded-tr-xl">สัดส่วน</th>
              </tr>
            </thead>
            <tbody>
              {topSellingProducts.map(([name, qty], idx) => {
                const maxQty = topSellingProducts[0]?.[1] || 1
                const pct = (qty / maxQty) * 100
                return (
                  <tr key={name} className={`border-b border-gray-200 hover:bg-blue-50 transition-colors ${idx % 2 === 0 ? 'bg-white' : 'bg-gray-50'}`}>
                    <td className="p-3 text-center">
                      {idx < 3 ? (
                        <span className={`inline-flex items-center justify-center w-7 h-7 rounded-full text-xs font-bold text-white ${
                          idx === 0 ? 'bg-yellow-500' : idx === 1 ? 'bg-gray-400' : 'bg-amber-700'
                        }`}>
                          {idx + 1}
                        </span>
                      ) : (
                        <span className="text-gray-500 font-semibold">{idx + 1}</span>
                      )}
                    </td>
                    <td className="p-3 font-semibold text-gray-900">{name}</td>
                    <td className="p-3 text-center font-bold text-blue-700">{qty.toLocaleString()}</td>
                    <td className="p-3">
                      <div className="w-full bg-gray-100 rounded-full h-2.5">
                        <div
                          className="h-2.5 rounded-full bg-blue-500 transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </td>
                  </tr>
                )
              })}
              {topSellingProducts.length === 0 && (
                <tr>
                  <td colSpan={4} className="p-6 text-center text-gray-400">ไม่มีข้อมูล</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      {targetModalOpen && goals && (
        <SalesTargetModal date={today} goals={goals} onClose={() => setTargetModalOpen(false)}
          onSaved={(savedGoals) => {
            targetRequest.current?.abort()
            setGoals((previous) => ({ ...previous, ...savedGoals }))
            setTargetModalOpen(false)
            void refreshGoals()
          }} />
      )}
    </div>
  )
}
