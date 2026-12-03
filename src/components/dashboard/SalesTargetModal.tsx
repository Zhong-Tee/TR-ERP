import { useState, type FormEvent } from 'react'
import Modal from '../ui/Modal'
import { supabase } from '../../lib/supabase'
import { salesPeriods, salesPeriodStart, type SalesPeriod } from '../../lib/salesPeriods'

type Props = {
  date: string
  goals: Partial<Record<SalesPeriod, number>>
  onClose: () => void
  onSaved: (savedGoals: Partial<Record<SalesPeriod, number>>) => void
}

export default function SalesTargetModal({ date, goals, onClose, onSaved }: Props) {
  const [values, setValues] = useState({
    day: String(goals.day ?? ''),
    month: String(goals.month ?? ''),
    year: String(goals.year ?? ''),
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [focusedPeriod, setFocusedPeriod] = useState<SalesPeriod | null>(null)

  async function save(event: FormEvent) {
    event.preventDefault()
    const invalidPeriod = salesPeriods.find(({ key }) => {
      const value = values[key]
      return value !== '' && (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(value) || Number(value) > 999999999999.99)
    })
    if (invalidPeriod) {
      setError(`${invalidPeriod.goalLabel} ต้องอยู่ระหว่าง 0 ถึง 999,999,999,999.99 บาท และมีทศนิยมไม่เกิน 2 ตำแหน่ง`)
      return
    }
    const rows = salesPeriods
      .filter(({ key }) => values[key] !== String(goals[key] ?? ''))
      .map(({ key }) => ({
        period: key,
        period_start: salesPeriodStart(key, date),
        amount: Number(values[key]),
      }))
    if (!rows.length) {
      onClose()
      return
    }
    setSaving(true)
    setError('')
    try {
      const { error: saveError } = await supabase.from('sales_targets').upsert(rows)
      if (saveError) throw saveError
      onSaved(Object.fromEntries(rows.map(({ period, amount }) => [period, amount])))
    } catch {
      setError('บันทึกเป้ายอดขายไม่สำเร็จ กรุณาลองอีกครั้ง')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open onClose={() => !saving && onClose()} showCloseButton={!saving} ariaLabelledby="sales-target-title" contentClassName="max-w-md">
      <form onSubmit={save} className="space-y-4 p-6">
        <h2 id="sales-target-title" className="text-lg font-semibold">ตั้งเป้ายอดขาย</h2>
        <p className="text-sm text-gray-600">เป้าแต่ละแบบจะใช้ต่อเนื่องทุกวัน ทุกเดือน และทุกปี จนกว่าจะเปลี่ยน</p>
        {salesPeriods.map(({ key, goalLabel }) => (
          <label key={key} className="block text-sm font-medium">
            {goalLabel} · บาท
            <input
              type="text" inputMode="decimal"
              disabled={saving}
              value={focusedPeriod === key ? values[key] : values[key].replace(/^\d+/, (integer) =>
                integer.replace(/\B(?=(\d{3})+$)/g, ',')
              )}
              placeholder="ยังไม่ได้ตั้งเป้า"
              onFocus={() => setFocusedPeriod(key)}
              onBlur={() => setFocusedPeriod(null)}
              onChange={(event) => {
                const value = event.target.value.replace(/,/g, '')
                if (!/^\d*(?:\.\d{0,2})?$/.test(value)) return
                setValues((previous) => ({ ...previous, [key]: value }))
                setError('')
              }}
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2"
            />
          </label>
        ))}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <button disabled={saving} className="rounded-lg bg-blue-600 px-4 py-2 text-white disabled:opacity-50">
          {saving ? 'กำลังบันทึก…' : 'บันทึกเป้ายอดขาย'}
        </button>
      </form>
    </Modal>
  )
}
