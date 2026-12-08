// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import WarehouseTransfers from './WarehouseTransfers'

const state = vi.hoisted(() => ({ rpc: vi.fn(), from: vi.fn() }))
vi.mock('../lib/supabase', () => ({ supabase: state }))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('shows both location balances, reloads if stock changes, and confirms only the reviewed amounts', async () => {
  const product = { product_code: '110000265', product_name: 'ยางลบสีฟ้า', unit_name: 'ชิ้น' }
  const locations = [{ id: 'move', code: 'MOVE', is_active: true }, { id: 'reserve', code: 'ST-02', is_active: true }]
  let destination = 369
  let posted = false
  const saved = { id: 'line', product_id: 'blue', transfer_id: 'transfer', qty: 800, pr_products: product,
    source_qty_before: 800, source_qty_after: 0, destination_qty_before: 400, destination_qty_after: 1200 }
  state.from.mockImplementation((table: string) => {
    const filters = { source: false }
    const query = {
      select: () => query, order: () => query, limit: () => query, in: () => query, gt: () => query,
      eq: () => { filters.source = true; return query }, abortSignal: () => query,
      then: (resolve: (result: unknown) => unknown) => Promise.resolve({ error: null, data:
        table === 'wh_storage_locations' ? locations : table === 'wh_location_stock' ? filters.source
          ? [{ product_id: 'blue', qty: 800, pr_products: product }]
          : [{ product_id: 'blue', location_id: 'move', qty: 800 }, { product_id: 'blue', location_id: 'reserve', qty: destination }]
          : table === 'wh_stock_transfers' && posted ? [{ id: 'transfer', transfer_no: 'TRF-001', status: 'posted',
            from_location_id: 'move', to_location_id: 'reserve', posted_at: '2026-12-09T01:00:00Z', wh_stock_transfer_items: [saved] }]
            : table === 'wh_stock_transfer_items' && posted ? [saved] : [],
      }).then(resolve),
    }
    return query
  })
  state.rpc.mockResolvedValueOnce({ error: { message: 'ยอดหรือรายการสินค้าเปลี่ยน', details: 'stock_transfer_changed' } })
    .mockImplementationOnce(async () => { posted = true; return { error: null } })
  render(<MemoryRouter initialEntries={['/warehouse/transfers?create=1']}><WarehouseTransfers /></MemoryRouter>)
  await within(screen.getByLabelText('ต้นทาง')).findByRole('option', { name: 'MOVE' })
  fireEvent.change(screen.getByLabelText('ต้นทาง'), { target: { value: 'move' } })
  fireEvent.change(screen.getByLabelText('ปลายทาง'), { target: { value: 'reserve' } })
  fireEvent.click(await screen.findByRole('button', { name: /110000265/ }))
  fireEvent.change(screen.getByPlaceholderText('จำนวน'), { target: { value: '800' } })
  fireEvent.click(screen.getByRole('button', { name: 'ตรวจสอบก่อนย้าย' }))
  const review = await screen.findByRole('dialog', { name: 'ตรวจสอบยอดก่อนย้าย' })
  const cellTexts = () => within(review).getAllByRole('cell').map(cell => cell.textContent)
  expect(cellTexts()).toEqual(['800 ชิ้น', '800', '0', '369', (1169).toLocaleString()])
  expect(state.rpc).not.toHaveBeenCalled()
  const confirm = within(review).getByRole('button', { name: 'ยืนยันการย้าย' })
  fireEvent.click(confirm)
  await within(review).findByRole('alert')
  expect((confirm as HTMLButtonElement).disabled).toBe(true)
  destination = 400
  fireEvent.click(within(review).getByRole('button', { name: 'โหลดยอดล่าสุด' }))
  await waitFor(() => expect(cellTexts()).toEqual(['800 ชิ้น', '800', '0', '400', (1200).toLocaleString()]))
  fireEvent.click(confirm)
  await screen.findByText('ยืนยันการย้ายตำแหน่งเรียบร้อยแล้ว')
  expect(state.rpc).toHaveBeenLastCalledWith('rpc_create_stock_transfer', expect.objectContaining({
    p_items: [{ product_id: 'blue', qty: 800, source_qty_before: 800, destination_qty_before: 400 }], p_post: true,
  }))
  destination = 500
  fireEvent.click(await screen.findByText('TRF-001'))
  await screen.findByText('ยอดก่อน–หลัง ณ เวลายืนยันใบย้าย')
  expect(within(screen.getByRole('dialog')).getAllByRole('cell').map(cell => cell.textContent))
    .toEqual(['800 ชิ้น', '800', '0', '400', (1200).toLocaleString()])
})
