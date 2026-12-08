import { useEffect, useState, type FormEvent } from 'react'
import Modal from '../ui/Modal'
import { loadPurchaseFreightChanges, savePurchaseFreight, type FreightLotChange, type PurchaseFreightChanges } from '../../lib/purchaseApi'
import type { InventoryGR, InventoryPO } from '../../types'

export const FREIGHT_LABELS = {
  origin: 'ค่าขนส่งภายในต่างประเทศถึงโกดังต้นทาง',
  inbound: 'ค่าขนส่งจากโกดังต้นทางถึงไทย',
  domestic: 'ค่าขนส่งในประเทศ',
}

const METHODS = [['sea', 'ทางเรือ'], ['air', 'ทางอากาศ'], ['express', 'ด่วน (Express)'], ['land', 'ทางรถ']]
const CURRENCIES = [['CNY', 'CNY (หยวน)'], ['USD', 'USD (ดอลลาร์)'], ['EUR', 'EUR (ยูโร)'], ['JPY', 'JPY (เยน)'], ['THB', 'THB (บาท)']]
const fieldClass = 'mt-1 block w-full rounded-lg border px-3 py-2 text-sm'
const money = (value: number) => value.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const inputValue = (value?: number | string | null) => value == null ? '' : String(value)
const numberOrNull = (value: string) => value.trim() === '' ? null : Number(value)

interface Props {
  po: InventoryPO
  gr?: InventoryGR
  canReview: boolean
  onClose: () => void
  onSaved: () => void
}

export default function PurchaseFreightModal({ po, gr, canReview, onClose, onSaved }: Props) {
  const [origin, setOrigin] = useState(inputValue(po.intl_shipping_cost))
  const [rate, setRate] = useState(inputValue(po.intl_exchange_rate))
  const [currency, setCurrency] = useState(po.intl_shipping_currency || 'CNY')
  const [method, setMethod] = useState(po.intl_shipping_method || '')
  const [inbound, setInbound] = useState(inputValue(po.inbound_freight_thb))
  const [domestic, setDomestic] = useState(inputValue(gr?.dom_shipping_cost))
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [review, setReview] = useState<FreightLotChange[] | null>(null)
  const [history, setHistory] = useState<Awaited<ReturnType<typeof loadPurchaseFreightChanges>>>([])
  const [historyError, setHistoryError] = useState(false)

  useEffect(() => {
    let active = true
    loadPurchaseFreightChanges(po.id).then(rows => { if (active) setHistory(rows) })
      .catch(() => { if (active) setHistoryError(true) })
    return () => { active = false }
  }, [po.id])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    setError('')
    const changes: PurchaseFreightChanges = {}
    const originChanged = origin !== inputValue(po.intl_shipping_cost) || rate !== inputValue(po.intl_exchange_rate) ||
      currency !== (po.intl_shipping_currency || 'CNY') || method !== (po.intl_shipping_method || '')
    if (originChanged) changes.origin = { amount: numberOrNull(origin), currency, rate: numberOrNull(rate), method }
    if (inbound !== inputValue(po.inbound_freight_thb)) changes.inbound = numberOrNull(inbound)
    if (gr && domestic !== inputValue(gr.dom_shipping_cost)) changes.domestic = numberOrNull(domestic)
    if (!Object.keys(changes).length) { setError('กรุณาแก้ไขค่าขนส่งอย่างน้อยหนึ่งรายการ'); return }
    if (!reason.trim()) { setError('กรุณาระบุเหตุผลการแก้ไข'); return }
    if (changes.origin && (changes.origin.amount ?? 0) > 0 && currency !== 'THB' && !(Number(rate) > 0)) {
      setError('กรุณาระบุอัตราแลกเปลี่ยนมากกว่า 0'); return
    }

    const request = { poId: po.id, grId: gr?.id, changes, reason: reason.trim() }
    setSaving(true)
    try {
      await savePurchaseFreight({ ...request, preview: false, expectedLots: review ?? undefined })
      onSaved()
    } catch (failure) {
      try {
        if (failure && typeof failure === 'object' && 'details' in failure && ['freight_review_required', 'freight_review_stale'].includes(String(failure.details))) {
          const result = await savePurchaseFreight({ ...request, preview: true })
          setReview(result.lot_changes.some(lot => lot.requires_review) ? result.lot_changes : null)
        } else {
          throw failure
        }
      } catch (saveError) {
        setError(saveError && typeof saveError === 'object' && 'message' in saveError ? String(saveError.message) : 'บันทึกค่าขนส่งไม่สำเร็จ')
      }
    } finally {
      setSaving(false)
    }
  }

  const relevantHistory = history.filter(entry => !gr || entry.gr_id === gr.id ||
    entry.before_values.origin_thb !== entry.after_values.origin_thb || entry.before_values.inbound !== entry.after_values.inbound)

  return (
    <Modal open onClose={() => { if (!saving) onClose() }} showCloseButton={!saving}
      stackClassName="z-[60]" ariaLabelledby="purchase-freight-title" contentClassName="max-w-2xl">
      <form onSubmit={save} className="space-y-4 p-5 text-gray-900">
        <h2 id="purchase-freight-title" className="pr-8 text-lg font-bold">ค่าขนส่ง</h2>
        <p className="text-sm text-gray-600">{po.po_no}{gr && ` · ${gr.gr_no}`}</p>
        <fieldset disabled={saving || Boolean(review)} className="space-y-4">
          <section className="space-y-2 rounded-lg border p-3">
            <h3 className="text-sm font-semibold">{FREIGHT_LABELS.origin}</h3>
            <div className="grid grid-cols-2 gap-3 text-sm">
              <label>วิธีขนส่ง<select className={fieldClass} value={method} onChange={event => setMethod(event.target.value)}>
                <option value="">เลือกวิธีขนส่ง</option>
                {METHODS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select></label>
              <label>สกุลเงิน<select className={fieldClass} value={currency} onChange={event => setCurrency(event.target.value)}>
                {CURRENCIES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select></label>
              <label>ค่าขนส่ง ({currency})<input className={fieldClass} type="number" min="0" step="0.01" value={origin} onChange={event => setOrigin(event.target.value)} /></label>
              {currency !== 'THB' && <label>อัตราแลกเปลี่ยนเป็นบาท<input className={fieldClass} type="number" min="0.0001" step="0.0001" value={rate} onChange={event => setRate(event.target.value)} /></label>}
            </div>
            {origin !== '' && (currency === 'THB' || rate !== '' || Number(origin) === 0) && <p className="text-sm text-blue-800">รวม {money(Number(origin) * (currency === 'THB' ? 1 : Number(rate)))} บาท</p>}
          </section>
          <div className="grid gap-3 text-sm sm:grid-cols-2">
            <label>{FREIGHT_LABELS.inbound} (บาท)<input className={fieldClass} type="number" min="0" step="0.01" value={inbound} onChange={event => setInbound(event.target.value)} /></label>
            {gr && <label>{FREIGHT_LABELS.domestic} (บาท)<input className={fieldClass} type="number" min="0" step="0.01" value={domestic} onChange={event => setDomestic(event.target.value)} /></label>}
          </div>
          <p className="text-xs text-gray-600">สองช่วงแรกใช้ร่วมกันทั้ง PO ส่วนค่าขนส่งในประเทศใช้กับใบรับนี้ เว้นว่างได้ถ้ายังไม่ทราบยอด</p>
          <label className="block text-sm">เหตุผล<textarea className={fieldClass} rows={2} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
        </fieldset>
        {review && (
          <div className="space-y-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-semibold">ตรวจส่วนต่างของล็อตที่เคยตัดสต็อก</p>
            <ul className="space-y-1">{review.filter(lot => lot.requires_review).map(lot => <li key={`${lot.gr_no}-${lot.product_id}`}>
              {lot.gr_no} · {lot.product_code} · {Number(lot.issued_qty).toLocaleString('th-TH')} หน่วย · ส่วนต่าง {money(Number(lot.issued_difference))} บาท
            </li>)}</ul>
            <p>{canReview ? 'การยืนยันจะเก็บส่วนต่างไว้ในประวัติค่าขนส่งเพื่อใช้ปรับต้นทุนทางบัญชี' : 'ให้บัญชีหรือผู้ดูแลระบบสูงสุดตรวจและยืนยันรายการนี้'}</p>
            <button type="button" onClick={() => setReview(null)} disabled={saving} className="underline">กลับไปแก้จำนวน</button>
          </div>
        )}
        {(historyError || relevantHistory.length > 0) && <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-semibold">ประวัติค่าขนส่ง</summary>
          {historyError && <p className="mt-2 text-red-700">โหลดประวัติไม่สำเร็จ</p>}
          {relevantHistory.map(entry => <div key={entry.id} className="border-t py-2 first:mt-2">
            <div className="text-gray-500">{new Date(entry.changed_at).toLocaleString('th-TH')}</div>
            <p className="break-words">{entry.reason}</p>
            {Object.entries({ origin_thb: FREIGHT_LABELS.origin, inbound: FREIGHT_LABELS.inbound, domestic: FREIGHT_LABELS.domestic }).map(([key, label]) =>
              entry.before_values[key] !== entry.after_values[key] && <p key={key}>{label} {entry.before_values[key] == null ? 'รอกรอก' : money(entry.before_values[key])} → {entry.after_values[key] == null ? 'รอกรอก' : `${money(entry.after_values[key])} บาท`}</p>)}
            {entry.lot_changes.some(lot => lot.requires_review) && <p className="text-amber-800">ส่วนต่างของที่ตัดแล้ว {money(entry.lot_changes.reduce((sum, lot) => sum + Number(lot.issued_difference), 0))} บาท</p>}
          </div>)}
        </details>}
        {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={saving} onClick={onClose} className="rounded-lg border px-4 py-2 text-sm">ปิด</button>
          <button type="submit" disabled={saving || (Boolean(review) && !canReview)} className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {saving ? 'กำลังบันทึก…' : review ? 'ยืนยันส่วนต่างและบันทึก' : 'บันทึกค่าขนส่ง'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
