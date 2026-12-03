// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { COVER_PRODUCT_CODE, readCoverPattern, writeCoverPattern } from '../../lib/coverPatterns'
import { CoverPatternPicker, CoverPatternPreview } from './CoverPattern'

vi.mock('../../lib/supabase', () => ({
  supabase: { storage: { from: (bucket: string) => ({
    getPublicUrl: (path: string) => ({ data: { publicUrl: `/${bucket}/${path}` } }),
  }) } },
}))

afterEach(cleanup)

it('reads existing note formats without confusing longer codes or URL segments', () => {
  expect(readCoverPattern('ปกwc4')).toEqual({ code: 'WC4', ambiguous: false })
  expect(readCoverPattern('WC4/ปกตามลิงก์')).toEqual({ code: 'WC4', ambiguous: false })
  expect(readCoverPattern('WC40 https://example.com/WC4').code).toBeNull()
  expect(readCoverPattern('ปกWC4 / WC7').ambiguous).toBe(true)
  expect(writeCoverPattern('ขอแพ็คแยก', 'WC4')).toBe('ขอแพ็คแยก / ปกWC4')
  expect(writeCoverPattern('ขอแพ็คแยก / ปกWC4 https://example.com/WC4', 'WC7'))
    .toBe('ขอแพ็คแยก / ปกWC7 https://example.com/WC4')
})

it('chooses a cover without submitting the order form', () => {
  const onSubmit = vi.fn((event) => event.preventDefault())
  const onSelect = vi.fn()
  render(<form onSubmit={onSubmit}><CoverPatternPicker notes="ปกWC4" onSelect={onSelect} /></form>)
  fireEvent.click(screen.getByRole('button', { name: 'เลือกลายปก' }))
  const dialog = screen.getByRole('dialog', { name: 'เลือกลายปก' })
  expect(within(dialog).getAllByRole('img')).toHaveLength(9)
  fireEvent.click(within(dialog).getByRole('button', { name: 'เลือกปก WC7' }))
  expect(onSelect).toHaveBeenCalledTimes(1)
  expect(onSelect).toHaveBeenCalledWith('WC7')
  expect(onSubmit).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('limits the preview to the target product and opens the uploaded PNG', () => {
  const { rerender } = render(<CoverPatternPreview productCode="110000085" notes="ปกWC4" />)
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<CoverPatternPreview productCode={COVER_PRODUCT_CODE} notes="ปกWC4 / ปกWC5" />)
  expect(screen.getByText('พบหลายรหัสปก กรุณาตรวจสอบหมายเหตุ')).toBeTruthy()
  rerender(<CoverPatternPreview productCode={COVER_PRODUCT_CODE} notes="ปกWC4" />)
  fireEvent.click(screen.getByRole('button', { name: 'ดูรูปปก WC4 ขนาดใหญ่' }))
  const dialog = screen.getByRole('dialog', { name: 'ปก WC4' })
  const image = within(dialog).getByRole('img', { name: 'ปก WC4' })
  expect(image.getAttribute('src')).toBe('/product-images/covers/110000084/WC4.png')
  fireEvent.error(image)
  expect(within(dialog).getByText('เปิดรูปปก WC4 ไม่ได้')).toBeTruthy()
  fireEvent.keyDown(within(dialog).getByRole('button', { name: 'ปิดหน้าต่าง' }), { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'ดูรูปปก WC4 ขนาดใหญ่' }))
})
