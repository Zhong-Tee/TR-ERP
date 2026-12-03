import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { AUTOMATIC_GIFT_NOTE, reconcileAutomaticGifts, validateAutomaticGiftRules, type AutomaticGiftRule, type GiftProduct } from './automaticGiftRules'

const migration = readFileSync(new URL('../../supabase/migrations/20261203110000_order_automatic_gift_settings.sql', import.meta.url), 'utf8')
const defaults = JSON.parse(migration.match(/'(\[[\s\S]*?\])'::jsonb/)?.[1] || 'null') as AutomaticGiftRule[]

const products: GiftProduct[] = [
  { id: 'tube', product_name: 'Tube', product_code: 'tube-1', product_category: 'TUBE' },
  { id: 'pencil', product_name: 'Pencil', product_code: '110000104' },
  { id: 'rope', product_name: 'เชือกคละสี 10 เส้น', product_code: '110000025' },
  { id: 'sharpener', product_name: 'กบเหลา JUMBO', product_code: '110000121' },
  { id: 'ink', product_name: 'หมึกแฟลชพลาสติก 5 ml. (ดำ)', product_code: 'ink-current-code' },
  { id: 'other', product_name: 'Manual gift', product_code: 'other' },
]

type BillItem = { id?: string; product_id: string; product_name?: string; quantity: number; unit_price?: number; is_free?: boolean; is_detail_row?: boolean; ink_color?: string; notes?: string }
const createBillGift = (product: GiftProduct, quantity: number): BillItem => ({
  product_id: product.id, product_name: product.product_name, quantity, unit_price: 0, is_free: true, notes: AUTOMATIC_GIFT_NOTE,
})

describe('automatic gift settings', () => {
  it('seeds three valid rules and gives matching SKU quantities for sale and Marketplace rows', () => {
    expect(defaults).toHaveLength(3)
    expect(validateAutomaticGiftRules(defaults)).toBeNull()
    const sale: BillItem[] = [
      { product_id: 'tube', quantity: 3, ink_color: 'พลาสติกดำ' },
      { product_id: 'pencil', quantity: 2 },
      { product_id: 'pencil', quantity: 9, is_detail_row: true },
      { product_id: 'tube', quantity: 5, is_free: true },
    ]
    const expected = [['rope', 3], ['sharpener', 2], ['ink', 1]]
    const bill = reconcileAutomaticGifts(sale, products, defaults, 'OFFICE', createBillGift)
    expect(bill.items.slice(sale.length).map((item) => [item.product_id, item.quantity])).toEqual(expected)
    const marketplace = sale.filter((item) => !item.is_detail_row).map(({ quantity, ...item }) => ({
      product_id: item.product_id, qty: quantity, ink_color: item.ink_color, is_free: item.is_free,
    }))
    const mp = reconcileAutomaticGifts(marketplace, products, defaults, 'SPTR', (product, qty) => ({
      product_id: product.id, qty, ink_color: undefined, is_free: true,
    }))
    expect(mp.items.slice(marketplace.length).map((item) => [item.product_id, item.qty])).toEqual(expected)
  })

  it('updates a legacy gift in place and keeps manual gifts when the configured rule is disabled', () => {
    const existing: BillItem[] = [
      { product_id: 'tube', quantity: 3 },
      { id: 'legacy', product_id: 'rope', quantity: 1, is_free: true },
      { product_id: 'other', quantity: 1, is_free: true },
    ]
    const initial = reconcileAutomaticGifts(existing, products, defaults, 'OFFICE', createBillGift)
    expect(initial.items[1]).toMatchObject({ id: 'legacy', quantity: 3, notes: AUTOMATIC_GIFT_NOTE })
    expect(reconcileAutomaticGifts(initial.items, products, defaults, 'OFFICE', createBillGift).items).toBe(initial.items)
    const channelRules = defaults.map((rule) => ({ ...rule, channels: ['SPTR'] }))
    const updated = reconcileAutomaticGifts(initial.items, products, channelRules, 'OFFICE', createBillGift)
    expect(updated.items.map((item) => item.product_id)).toEqual(['tube', 'other'])
  })

  it('identifies missing rewards before returning any altered gift rows', () => {
    const existing = [{ product_id: 'pencil', quantity: 1 }]
    const result = reconcileAutomaticGifts(existing, products.filter((product) => product.id !== 'sharpener'), defaults, 'SPTR', createBillGift)
    expect(result.items).toBe(existing)
    expect(result.missing).toEqual(['กบเหลา JUMBO (110000121)'])
  })

  it('uses the expected reward in a catalog where the old code refers to a different product', () => {
    const catalog = products.map((product) => product.id === 'sharpener' ? { ...product, product_code: '110000504' } : product)
    catalog.push({ id: 'unrelated-stock', product_name: 'ตรายาง E7 หมีกอด', product_code: '110000121' })
    const result = reconcileAutomaticGifts([{ product_id: 'pencil', quantity: 1 }], catalog, defaults, 'SPTR', createBillGift)
    expect(result.items[1]).toMatchObject({ product_id: 'sharpener', quantity: 1, is_free: true })
  })
})
