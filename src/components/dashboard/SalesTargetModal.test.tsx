// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import SalesTargetModal from './SalesTargetModal'

const { upsert } = vi.hoisted(() => ({ upsert: vi.fn().mockResolvedValue({ error: null }) }))
vi.mock('../../lib/supabase', () => ({ supabase: { from: () => ({ upsert }) } }))
afterEach(cleanup)

it('groups amounts for display and saves an edited target as a number', async () => {
  render(<SalesTargetModal date="2026-12-03" goals={{ day: 30000, month: 1500000.25 }} onClose={vi.fn()} onSaved={vi.fn()} />)
  const daily = screen.getByRole('textbox', { name: /เป้ารายวัน/ })
  expect(daily).toHaveProperty('value', '30,000')
  expect(screen.getByRole('textbox', { name: /เป้ารายเดือน/ })).toHaveProperty('value', '1,500,000.25')
  expect(screen.getByRole('textbox', { name: /เป้ารายปี/ })).toHaveProperty('value', '')
  fireEvent.focus(daily)
  expect(daily).toHaveProperty('value', '30000')
  fireEvent.change(daily, { target: { value: '42,500.50' } })
  fireEvent.blur(daily)
  expect(daily).toHaveProperty('value', '42,500.50')
  fireEvent.click(screen.getByRole('button', { name: 'บันทึกเป้ายอดขาย' }))
  await waitFor(() => expect(upsert).toHaveBeenCalledWith([{ period: 'day', period_start: '2026-12-03', amount: 42500.5 }]))
})
