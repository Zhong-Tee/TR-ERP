import { isJumboSharpenerAutoGiftItem, isTubeAutoGiftItem } from './orderAutoGifts'

export type GiftMatch = {
  source: string
  giftCode: string
  giftName?: string
  quantity: number
}

export type AutomaticGiftRule = {
  name: string
  enabled: boolean
  kind: 'category' | 'product' | 'ink'
  basis: 'unit' | 'line'
  channels: string[]
  matches: GiftMatch[]
}

export type GiftProduct = {
  id: string
  product_code?: string | null
  product_name: string
  product_category?: string | null
}

type GiftItem = {
  product_id?: string | null
  product_name?: string | null
  product_name_raw?: string | null
  ink_color?: string | null
  quantity?: number | null
  qty?: number | null
  unit_price?: number | null
  is_free?: boolean
  is_detail_row?: boolean
  notes?: string | null
  field_snapshot?: Record<string, unknown> | null
}

export const AUTOMATIC_GIFT_NOTE = 'ของแถมอัตโนมัติจากระบบ'
const legacyInkNames = new Set(['ดำ', 'เขียว', 'แดง', 'น้ำเงิน'].map(
  (color) => `หมึกแฟลชพลาสติก 5 ml. (${color})`,
))

const normalize = (value?: string | null) => (value || '').trim().toUpperCase()
export const splitGiftValues = (source: string) => [...new Set(source.split(',').map(normalize).filter(Boolean))]

export function validateAutomaticGiftRules(rules: AutomaticGiftRule[]): string | null {
  for (const rule of rules) {
    if (!rule.name.trim() || !rule.matches.length) return 'กรุณาระบุชื่อกติกาและเพิ่มเงื่อนไขอย่างน้อยหนึ่งรายการ'
    const used = new Set<string>()
    for (const match of rule.matches) {
      const sources = splitGiftValues(match.source)
      if (!sources.length || !match.giftCode.trim() || !Number.isSafeInteger(match.quantity) || match.quantity < 1) {
        return `${rule.name}: กรุณาระบุเงื่อนไข สินค้าของแถม และจำนวนเต็มอย่างน้อย 1`
      }
      if (sources.some((source) => used.has(source))) return `${rule.name}: มีเงื่อนไขซ้ำในกติกาเดียวกัน`
      sources.forEach((source) => used.add(source))
    }
  }
  return null
}

export function isAutomaticGiftItem(item: GiftItem, products: GiftProduct[]): boolean {
  if (!item.is_free) return false
  if (item.notes === AUTOMATIC_GIFT_NOTE || item.field_snapshot?.auto_gift_type === 'plastic_ink') return true
  const productName = (item.product_name || item.product_name_raw || '').trim()
  const legacyItem = { ...item, product_name: productName }
  return isTubeAutoGiftItem(legacyItem, products)
    || isJumboSharpenerAutoGiftItem(legacyItem, products)
    || legacyInkNames.has(productName)
}

type RequiredGift = { product: GiftProduct; quantity: number }

export function reconcileAutomaticGifts<T extends GiftItem>(
  items: T[],
  products: GiftProduct[],
  rules: AutomaticGiftRule[],
  channel: string,
  createItem: (product: GiftProduct, quantity: number, existing?: T) => T,
): { items: T[]; missing: string[] } {
  const productById = new Map(products.map((product) => [product.id, product]))
  const required = new Map<string, RequiredGift>()
  const missing = new Set<string>()

  for (const rule of rules) {
    if (!rule.enabled || (rule.channels.length > 0 && !rule.channels.some((code) => normalize(code) === normalize(channel)))) continue
    for (const match of rule.matches) {
      const sources = new Set(splitGiftValues(match.source))
      let quantity = 0
      for (const item of items) {
        if (item.is_free || item.is_detail_row || !item.product_id) continue
        const product = productById.get(item.product_id)
        const units = Number(item.quantity ?? item.qty ?? 0)
        if (!product || !Number.isFinite(units) || units <= 0) continue
        const source = rule.kind === 'category' ? product.product_category
          : rule.kind === 'product' ? product.product_code : item.ink_color
        if (sources.has(normalize(source))) quantity += match.quantity * (rule.basis === 'line' ? 1 : units)
      }
      if (quantity <= 0) continue

      const gift = findConfiguredGiftProduct(products, match)
      if (!gift) {
        missing.add(`${rule.name} (${match.giftCode})`)
        continue
      }
      required.set(gift.id, { product: gift, quantity: quantity + (required.get(gift.id)?.quantity || 0) })
    }
  }

  if (missing.size) return { items, missing: [...missing] }
  let changed = false
  const next: T[] = []
  for (const item of items) {
    if (!isAutomaticGiftItem(item, products)) {
      next.push(item)
      continue
    }
    const gift = required.get(item.product_id || '')
    if (!gift) {
      changed = true
      continue
    }
    required.delete(gift.product.id)
    if ((item.quantity ?? item.qty) === gift.quantity && item.unit_price === 0
      && (item.product_name ?? item.product_name_raw) === gift.product.product_name
      && item.notes === AUTOMATIC_GIFT_NOTE && !item.is_detail_row) {
      next.push(item)
      continue
    }
    changed = true
    next.push({ ...item, ...createItem(gift.product, gift.quantity, item) })
  }
  for (const gift of required.values()) {
    changed = true
    next.push(createItem(gift.product, gift.quantity))
  }
  return { items: changed ? next : items, missing: [] }
}

export function findConfiguredGiftProduct<T extends GiftProduct>(products: T[], match: GiftMatch): T | undefined {
  const code = normalize(match.giftCode)
  const byCode = code ? products.find((product) => normalize(product.product_code) === code) : undefined
  if (!match.giftName || byCode?.product_name.trim() === match.giftName) return byCode
  // Seeded rules also carry the expected name because legacy codes differ across catalogs.
  const byName = products.filter((product) => product.product_name.trim() === match.giftName)
  return byName.length === 1 ? byName[0] : undefined
}
