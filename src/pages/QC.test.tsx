// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import QC from './QC'

const api = vi.hoisted(() => ({
  saveQcRecord: vi.fn(),
  fetchChecklistForProduct: vi.fn(),
  fetchSessionRecords: vi.fn(),
}))

vi.mock('../contexts/AuthContext', () => ({ useAuthContext: () => ({ user: { username: 'tester', role: 'qc' } }) }))
vi.mock('../contexts/MenuAccessContext', () => ({ useMenuAccess: () => ({ hasAccess: () => true }) }))
vi.mock('../lib/supabase', () => ({
  supabase: {
    rpc: async () => ({}),
    channel: () => ({ on() { return this }, subscribe() { return this } }),
    removeChannel: vi.fn(),
    from: () => ({
      select() { return this }, eq() { return this }, order() { return this }, limit() { return this },
      single: async () => ({ data: null }),
    }),
  },
}))
vi.mock('../lib/qcApi', () => ({
  ...api,
  fetchWorkOrdersWithProgress: async () => [{ id: 'wo', work_order_name: 'TEST', remaining: 4, due_bills: [] }],
  fetchItemsByWorkOrder: async () => ['STK', 'FIBERLASER', 'STK', null].map((category, i) => ({
    uid: 'B-' + i, bill_no: 'B', source_order_item_id: 'item-' + i, unit_index: 1, qty: 1,
    product_code: 'P' + i, product_name: 'Product ' + i, product_category: category,
    status: 'pending', cartoon_name: '0',
  })),
  fetchOpenSessionForWo: async () => ({ id: 'session', start_time: '2026-12-17T01:00:00Z' }),
  fetchSettingsReasons: async () => [{ id: 'r', reason_text: 'งานเสีย' }],
  fetchQcCategoryGroups: async () => [],
  fetchInkTypes: async () => [],
  fetchRejectItemCount: async () => 0,
  getPublicUrl: () => '/test.jpg',
  saveWorkOrderName: vi.fn(), setSessionBackup: vi.fn(), clearSessionBackup: vi.fn(),
}))

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  api.saveQcRecord.mockResolvedValue({})
  api.fetchChecklistForProduct.mockResolvedValue([])
  api.fetchSessionRecords.mockResolvedValue([])
})
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const category = () => screen.getByLabelText('หมวดหมู่สินค้า') as HTMLSelectElement
const choose = (value: string) => fireEvent.change(category(), { target: { value } })
const pass = () => screen.getByRole('button', { name: 'ผ่าน (Space)' }) as HTMLButtonElement
const space = (repeat = false) => fireEvent.keyDown(window, { code: 'Space', key: ' ', repeat })
const saved = () => api.saveQcRecord.mock.calls.map(([, item]) => [item.uid, item.status])
const ready = () => waitFor(() => expect(pass().disabled).toBe(false), { timeout: 2000 })
async function open() {
  render(<QC />)
  fireEvent.click(await screen.findByRole('button', { name: 'เริ่ม QC' }))
  await screen.findByRole('option', { name: 'STK' })
}

it('keeps all-items read-only and limits arrows, buttons and barcode scans to the chosen category', async () => {
  await open()
  fireEvent.click(screen.getByText('Product 0'))
  expect(pass().disabled).toBe(true)
  space()
  choose('STK')
  await ready()
  fireEvent.click(screen.getByText('ถัดไป'))
  expect(screen.getByRole('heading', { name: 'Product 2' })).toBeTruthy()
  fireEvent.keyDown(screen.getByText('ก่อนหน้า'), { key: 'ArrowLeft' })
  expect(screen.getByRole('heading', { name: 'Product 0' })).toBeTruthy()
  const input = screen.getByPlaceholderText('สแกน UID')
  fireEvent.change(input, { target: { value: 'B-1' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(screen.getByRole('alert').textContent).toContain('อยู่คนละหมวด')
  space()
  expect(api.saveQcRecord).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: 'B-2' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await ready()
  fireEvent.click(pass())
  await screen.findByRole('heading', { name: 'Product 0' })
  expect(saved()).toEqual([['B-2', 'pass']])
})

it('locks during save, ignores held Space and rapid taps, and stops at the end of a filtered category', async () => {
  let finish!: () => void
  api.saveQcRecord.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
  await open()
  choose('STK')
  fireEvent.click(screen.getByText('รายการไม่ได้ QC'))
  await ready()
  space(true)
  expect(saved()).toEqual([])
  space()
  space()
  expect(category().disabled).toBe(true)
  fireEvent.click(screen.getByText('กำลังบันทึก…'))
  expect(saved()).toEqual([['B-0', 'pass']])
  await act(async () => finish())
  expect(screen.getByRole('heading', { name: 'Product 2' })).toBeTruthy()
  space()
  fireEvent.click(pass())
  await ready()
  space(true)
  expect(saved()).toEqual([['B-0', 'pass']])
  space()
  await screen.findByText(/ตรวจครบหมวด STK แล้ว/)
  expect(category().value).toBe('STK')
  expect(screen.queryByText('ผ่าน (Space)')).toBeNull()
  space()
  expect(saved()).toEqual([['B-0', 'pass'], ['B-2', 'pass']])
})

it('stops on a failure, skips restored units and permits selecting uncategorized work explicitly', async () => {
  api.fetchSessionRecords.mockResolvedValue([{ order_item_id: 'item-2', unit_index: 1, status: 'pass' }])
  await open()
  choose('STK')
  fireEvent.click(screen.getByText('ไม่ผ่าน (0)'))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.click(dialog.getByText('งานเสีย'))
  space()
  fireEvent.click(dialog.getByText('ตกลง'))
  await screen.findByText(/ตรวจครบหมวด STK แล้ว/)
  expect(saved()).toEqual([['B-0', 'fail']])
  fireEvent.click(screen.getByText('Product 2'))
  expect(pass().disabled).toBe(true)
  choose('ไม่ระบุหมวด')
  await ready()
  space()
  await screen.findByText(/ตรวจครบหมวด ไม่ระบุหมวด แล้ว/)
  expect(saved()).toEqual([['B-0', 'fail'], ['B-3', 'pass']])
})

it('blocks shortcuts until the checklist is ready and keeps the same unit on a failed save', async () => {
  let resolveChecklist!: (items: unknown[]) => void
  api.fetchChecklistForProduct.mockReturnValueOnce(new Promise<unknown[]>((resolve) => { resolveChecklist = resolve }))
  api.saveQcRecord.mockRejectedValueOnce(new Error('offline'))
  await open()
  choose('FIBERLASER')
  space()
  await act(async () => resolveChecklist([{ id: 'a', title: 'ตรวจสี', topic_name: 'สี' }]))
  space()
  expect(saved()).toEqual([])
  fireEvent.click(screen.getByLabelText('ตรวจสี'))
  space()
  expect((await screen.findByRole('alert')).textContent).toContain('offline')
  expect(screen.getByRole('heading', { name: 'Product 1' })).toBeTruthy()
  fireEvent.click(pass())
  await screen.findByText(/ตรวจครบหมวด FIBERLASER แล้ว/)
})

it('ignores a late checklist from the previous category and requires a successful retry', async () => {
  let previous!: (items: unknown[]) => void
  api.fetchChecklistForProduct
    .mockReturnValueOnce(new Promise<unknown[]>((resolve) => { previous = resolve }))
    .mockRejectedValueOnce(new Error('offline'))
  await open()
  choose('STK')
  choose('FIBERLASER')
  await screen.findByText('โหลดเช็กลิสต์ไม่สำเร็จ')
  await act(async () => previous([]))
  const input = screen.getByPlaceholderText('สแกน UID')
  fireEvent.keyDown(input, { key: ' ', code: 'Space' })
  expect(saved()).toEqual([])
  fireEvent.click(screen.getByText('ลองใหม่'))
  await ready()
  fireEvent.keyDown(input, { key: ' ', code: 'Space' })
  await screen.findByText(/ตรวจครบหมวด FIBERLASER แล้ว/)
  expect(saved()).toEqual([['B-1', 'pass']])
})
