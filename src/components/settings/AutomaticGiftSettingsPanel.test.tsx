// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AutomaticGiftRule } from '../../lib/automaticGiftRules'
import AutomaticGiftSettingsPanel from './AutomaticGiftSettingsPanel'

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  updates: vi.fn(),
  products: vi.fn(),
}))

vi.mock('../../lib/automaticGiftSettings', () => ({ loadAutomaticGiftSettings: mocks.load }))
vi.mock('../../lib/supabasePagination', () => ({ fetchAllSupabasePagesResult: mocks.products }))
vi.mock('../wms/wmsUtils', () => ({ getProductImageUrl: (code: string) => code ? `/product-images/${code}.jpg` : '' }))
vi.mock('../../lib/supabase', () => ({
  supabase: {
    from: (table: string) => ({
      select: () => ({
        order: async () => ({ data: table === 'channels' ? [{ channel_code: 'SPTR', channel_name: 'Shopee' }] : [{ ink_name: 'พลาสติกดำ' }] }),
      }),
      update: (payload: unknown) => {
        mocks.updates(payload)
        const query = { eq: () => query, select: () => query, maybeSingle: async () => ({ data: { version: 2 } }) }
        return query
      },
    }),
  },
}))

const rules: AutomaticGiftRule[] = [
  { name: 'เชือก TUBE', enabled: true, kind: 'category', basis: 'unit', channels: [], matches: [{ source: 'TUBE', giftCode: 'ROPE', quantity: 1 }] },
  { name: 'กบเหลา JUMBO', enabled: true, kind: 'product', basis: 'unit', channels: [], matches: [{ source: 'PENCIL', giftCode: 'SHARP', quantity: 1 }] },
  { name: 'หมึกแฟลช', enabled: true, kind: 'ink', basis: 'line', channels: [], matches: [{ source: 'พลาสติกดำ', giftCode: 'INK', quantity: 1 }] },
]

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('lists rules with product images, saves selections, and switches a rule from the list', async () => {
  mocks.load.mockResolvedValue({ version: 1, rules })
  mocks.products.mockResolvedValue({ data: [
    { id: '1', product_code: 'PENCIL', product_name: 'ดินสอ', product_category: 'TUBE' },
    { id: '2', product_code: 'ROPE', product_name: 'เชือก', product_category: 'ETC' },
    { id: '3', product_code: 'SHARP', product_name: 'กบเหลา', product_category: 'ETC' },
    { id: '4', product_code: 'INK', product_name: 'หมึก', product_category: 'ETC' },
  ] })
  const page = render(<AutomaticGiftSettingsPanel />)
  for (const rule of rules) expect(await screen.findByRole('heading', { name: rule.name })).toBeTruthy()
  expect(page.container.querySelector('img[src="/product-images/ROPE.jpg"]')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'แก้ไข เชือก TUBE' }))
  const dialog = screen.getByRole('dialog')
  const pickers = dialog.querySelectorAll('summary')
  pickers.forEach(picker => fireEvent.click(picker))
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Shopee/ }))
  fireEvent.click(within(dialog).getByRole('checkbox', { name: 'ETC' }))
  fireEvent.click(within(dialog).getByRole('radio', { name: /กบเหลา/ }))
  fireEvent.click(within(dialog).getByRole('button', { name: 'บันทึกกติกา' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  const edited = {
    ...rules[0], channels: ['SPTR'], matches: [{ source: 'TUBE,ETC', giftCode: 'SHARP', quantity: 1 }],
  }
  expect(mocks.updates).toHaveBeenNthCalledWith(1, { version: 2, rules: [edited, rules[1], rules[2]] })

  fireEvent.click(screen.getByRole('switch', { name: 'เปิดใช้งาน กบเหลา JUMBO' }))
  await waitFor(() => expect(screen.getByRole('switch', { name: 'เปิดใช้งาน กบเหลา JUMBO' }).getAttribute('aria-checked')).toBe('false'))
  expect(mocks.updates).toHaveBeenNthCalledWith(2, { version: 3, rules: [edited, { ...rules[1], enabled: false }, rules[2]] })
})
