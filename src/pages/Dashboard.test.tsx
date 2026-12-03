// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import Dashboard from './Dashboard'

vi.mock('../contexts/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: 'test-admin', role: 'admin' } }),
}))
vi.mock('../lib/salesPeriods', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/salesPeriods')>(),
  bangkokDate: () => '2026-12-03',
}))

const { fetchOrders, fetchTarget } = vi.hoisted(() => ({ fetchOrders: vi.fn(), fetchTarget: vi.fn() }))
vi.mock('../lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      let start = ''
      let topOrders = false
      let targetPeriod = ''
      let targetThrough = ''
      const query = {
        select: () => query,
        gte: (_column: string, value: string) => { start = value; return query },
        lte: (column: string, value: string) => {
          if (column === 'period_start') targetThrough = value
          return query
        },
        lt: () => query,
        order: () => query,
        range: () => query,
        limit: () => { topOrders = true; return query },
        eq: (column: string, value: string) => {
          if (column === 'period') targetPeriod = value
          return query
        },
        neq: () => query,
        maybeSingle: () => Promise.resolve({ data: fetchTarget(targetPeriod, targetThrough) ?? null, error: null }),
        abortSignal: () => query,
        then: (resolve: (result: unknown) => void, reject: (error: unknown) => void) =>
          Promise.resolve(table === 'or_orders' && !topOrders
            ? fetchOrders(start) : { data: [], error: null, count: 0 }).then(resolve, reject),
      }
      return query
    },
  },
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  fetchOrders.mockReset()
  fetchTarget.mockReset()
})

const orderResult = (amount: number) => ({
  data: [{ status: 'จัดส่งแล้ว', total_amount: amount, channel_code: 'TEST' }], error: null,
})

function selectPeriod(label: string) {
  fireEvent.click(screen.getByRole('button', { name: label }))
}

it('reuses each range and keeps the yearly snapshot visible during a single stale refresh', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let finishRefresh!: (result: ReturnType<typeof orderResult>) => void
  const yearlyRefresh = new Promise<ReturnType<typeof orderResult>>((resolve) => { finishRefresh = resolve })
  fetchOrders.mockImplementation((start: string) => start === '2026-12-01' ? orderResult(20_000) : orderResult(90_000))

  render(<MemoryRouter><Dashboard /></MemoryRouter>)
  await screen.findAllByText('฿20,000', { exact: true })
  selectPeriod('ปีนี้')
  await screen.findAllByText('฿90,000', { exact: true })

  selectPeriod('เดือนนี้')
  expect(screen.getAllByText('฿20,000', { exact: true }).length).toBeGreaterThan(0)
  selectPeriod('ปีนี้')
  expect(screen.getAllByText('฿90,000', { exact: true }).length).toBeGreaterThan(0)
  expect(fetchOrders.mock.calls).toEqual([['2026-12-01'], ['2026-01-01']])

  fetchOrders.mockImplementation((start: string) => start === '2026-01-01' ? yearlyRefresh : orderResult(20_000))
  selectPeriod('เดือนนี้')
  now += 5 * 60 * 1000 + 1
  selectPeriod('ปีนี้')
  expect(screen.getAllByText('฿90,000', { exact: true }).length).toBeGreaterThan(0)
  expect(screen.queryByText('กำลังโหลดข้อมูล…')).toBeNull()
  await waitFor(() => expect(fetchOrders.mock.calls.filter(([start]) => start === '2026-01-01')).toHaveLength(2))
  selectPeriod('เดือนนี้')
  selectPeriod('ปีนี้')
  expect(fetchOrders.mock.calls.filter(([start]) => start === '2026-01-01')).toHaveLength(2)

  await act(async () => finishRefresh(orderResult(91_000)))
  expect(screen.getAllByText('฿91,000', { exact: true }).length).toBeGreaterThan(0)
})

it('uses the latest saved targets even when they are from an earlier day, month, or year', async () => {
  const targets = {
    day: { period_start: '2026-12-02', amount: 500 },
    month: { period_start: '2026-11-01', amount: 2000 },
    year: { period_start: '2025-01-01', amount: 4000 },
  }
  fetchOrders.mockReturnValue(orderResult(1000))
  fetchTarget.mockImplementation((key: keyof typeof targets, through: string) =>
    targets[key]?.period_start <= through ? targets[key] : null)

  render(<MemoryRouter><Dashboard /></MemoryRouter>)
  await screen.findByText('50%', { exact: true })
  selectPeriod('วันนี้')
  await screen.findByText('200%', { exact: true })
  selectPeriod('ปีนี้')
  await screen.findByText('25%', { exact: true })
  expect(fetchTarget.mock.calls).toEqual([
    ['day', '2026-12-03'], ['month', '2026-12-03'], ['year', '2026-12-03'],
  ])
})
