// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PurchaseFreightModal from './PurchaseFreightModal'
import { loadPurchaseFreightChanges, savePurchaseFreight } from '../../lib/purchaseApi'
import type { InventoryGR, InventoryPO } from '../../types'

vi.mock('../../lib/purchaseApi', () => ({
  loadPurchaseFreightChanges: vi.fn(),
  savePurchaseFreight: vi.fn(),
}))

const po: InventoryPO = { id: 'po', po_no: 'PO-01', status: 'received', created_at: '', updated_at: '', intl_shipping_cost: 50, intl_exchange_rate: 5 }
const gr: InventoryGR = { id: 'gr', gr_no: 'GR-01', status: 'received', created_at: '', updated_at: '' }
const reviewLot = { product_id: 'a', product_code: 'SKU-01', gr_no: 'GR-01', issued_qty: 10, issued_difference: 20, requires_review: true }

describe('PurchaseFreightModal', () => {
  afterEach(cleanup)
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(loadPurchaseFreightChanges).mockResolvedValue([])
  })

  it('can record domestic freight later without changing either PO-wide charge', async () => {
    const onSaved = vi.fn()
    vi.mocked(savePurchaseFreight).mockResolvedValue({ changed: true, lot_changes: [] })
    render(<PurchaseFreightModal po={po} gr={gr} canReview={false} onClose={vi.fn()} onSaved={onSaved} />)
    fireEvent.change(screen.getByLabelText('ค่าขนส่งในประเทศ (บาท)'), { target: { value: '150' } })
    fireEvent.change(screen.getByLabelText('เหตุผล'), { target: { value: 'ได้รับใบแจ้งค่าขนส่ง' } })
    fireEvent.click(screen.getByRole('button', { name: 'บันทึกค่าขนส่ง' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(savePurchaseFreight).toHaveBeenCalledWith(expect.objectContaining({ poId: 'po', grId: 'gr', changes: { domestic: 150 } }))
  })

  it('shows the issued-cost difference before resubmitting the reviewed estimate', async () => {
    const onSaved = vi.fn()
    vi.mocked(savePurchaseFreight)
      .mockRejectedValueOnce({ details: 'freight_review_required' })
      .mockResolvedValueOnce({ changed: true, lot_changes: [reviewLot] })
      .mockResolvedValueOnce({ changed: true, lot_changes: [reviewLot] })
    render(<PurchaseFreightModal po={po} gr={gr} canReview onClose={vi.fn()} onSaved={onSaved} />)
    fireEvent.change(screen.getByLabelText('ค่าขนส่งจากโกดังต้นทางถึงไทย (บาท)'), { target: { value: '200' } })
    fireEvent.change(screen.getByLabelText('เหตุผล'), { target: { value: 'ได้รับใบแจ้งค่าขนส่ง' } })
    fireEvent.click(screen.getByRole('button', { name: 'บันทึกค่าขนส่ง' }))
    expect(await screen.findByText(/SKU-01.*20\.00 บาท/)).toBeTruthy()
    expect(onSaved).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'ยืนยันส่วนต่างและบันทึก' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(savePurchaseFreight).toHaveBeenLastCalledWith(expect.objectContaining({ changes: { inbound: 200 }, expectedLots: [reviewLot] }))
  })
})
