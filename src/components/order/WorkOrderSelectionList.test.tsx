// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import WorkOrderSelectionList from './WorkOrderSelectionList'

const { from, rpc, orderBy } = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), orderBy: vi.fn() }))
vi.mock('../../lib/supabase', () => ({ supabase: { from, rpc } }))
vi.mock('./OrderDetailView', () => ({ default: () => null }))

const bills = [
  { id: 'new', bill_no: 'FB003', channel_code: 'FBTR', created_at: '2026-11-03' },
  { id: 'claim', bill_no: 'REQ001', channel_code: 'FBTR', created_at: '2026-11-01', claim_shipping_confirmed_at: '2026-11-01' },
  { id: 'old', bill_no: 'FB001', channel_code: 'FBTR', created_at: '2026-11-01' },
  { id: 'blocked', bill_no: 'FB002', channel_code: 'FBTR', created_at: '2026-11-02' },
  { id: 'other', bill_no: 'LZ001', channel_code: 'LZTR', created_at: '2026-11-02' },
]

beforeEach(() => {
  vi.clearAllMocks()
  rpc.mockResolvedValue({ data: [{ order_id: 'blocked', reason: 'refund pending' }], error: null })
  from.mockImplementation((table: string) => {
    if (table === 'or_order_items') {
      const links = { select: () => links, in: () => links, not: () => links, order: async () => ({ data: [], error: null }) }
      return links
    }
    let ascending = false
    const query = {
      select: () => query, is: () => query, or: () => query,
      order: (field: string, options: { ascending: boolean }) => {
        orderBy(field, options)
        ascending = options.ascending
        return query
      },
      limit: async () => ({ data: [...bills].sort((a, b) => ascending ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at)), error: null }),
    }
    return query
  })
})
afterEach(cleanup)

async function openChannel() {
  render(<WorkOrderSelectionList />)
  fireEvent.click(await screen.findByRole('button', { name: 'FBTR: 3 บิล' }))
}
function selectedBills() {
  return screen.getAllByRole('row').slice(1).filter(row => (within(row).getByRole('checkbox') as HTMLInputElement).checked)
    .map(row => within(row).getAllByRole('button')[0].textContent)
}

it('displays newest first but selects oldest available bills on change and blur', async () => {
  await openChannel()
  expect(orderBy).toHaveBeenCalledWith('created_at', { ascending: true })
  expect(screen.getAllByRole('row').slice(1).map(row => within(row).getAllByRole('button')[0].textContent)).toEqual(['FB003', 'FB002', 'FB001'])
  expect(screen.getByText('(เลือกตามวันที่สร้างบิลจากเก่าไปใหม่)')).toBeTruthy()
  const quantity = screen.getByRole('spinbutton')
  fireEvent.change(quantity, { target: { value: '1' } })
  expect(selectedBills()).toEqual(['FB001'])
  fireEvent.change(quantity, { target: { value: '2' } })
  fireEvent.blur(quantity)
  expect(selectedBills()).toEqual(['FB003', 'FB001'])
})

it('handles excess quantity, clearing, invalid quantity, and channel changes', async () => {
  await openChannel()
  const quantity = screen.getByRole('spinbutton')
  fireEvent.change(quantity, { target: { value: '99' } })
  expect(selectedBills()).toEqual(['FB003', 'FB001'])
  fireEvent.change(quantity, { target: { value: '0' } })
  expect(selectedBills()).toEqual([])
  fireEvent.change(quantity, { target: { value: '1' } })
  fireEvent.click(screen.getByRole('button', { name: 'LZTR: 1 บิล' }))
  expect(selectedBills()).toEqual(['LZ001'])
  fireEvent.change(quantity, { target: { value: '' } })
  expect(selectedBills()).toEqual([])
})
