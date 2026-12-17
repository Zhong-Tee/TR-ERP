import { useState } from 'react'
import Modal from '../ui/Modal'
import { decideLateAppeal, type LateAppealCandidate, type LateOutcome } from '../../lib/lateAccumulationApi'

export function LateOutcomeSelect({ value, onChange, historical = false }: {
  value?: LateOutcome
  onChange: (value: LateOutcome) => void
  historical?: boolean
}) {
  return <label className="block text-sm">
    ผลต่อการมาสาย
    <select className="mt-1 w-full rounded-lg border px-3 py-2" value={value ?? ''}
      onChange={event => onChange(event.target.value as LateOutcome)}>
      <option value="" disabled>เลือกผลการพิจารณา</option>
      <option value="exempt">{historical ? 'ยกเว้นการมาสาย' : 'คืนคะแนนและยกเว้นการมาสาย'}</option>
      <option value="points_only">{historical ? 'คงผลคืนคะแนนอย่างเดียว' : 'คืนคะแนนอย่างเดียว'}</option>
    </select>
    <span className="mt-1 block text-xs text-gray-600">{value === 'exempt'
      ? 'ไม่นับครั้งและนาทีของวันนี้ ใบเตือนที่เกี่ยวข้องต้องให้ HR ทบทวน'
      : 'กรณีมาสายจริงแต่ได้รับการผ่อนผันคะแนน ให้เลือกคืนคะแนนอย่างเดียว ยอดสายและข้อยกเว้นเดิมจะไม่เปลี่ยน'}</span>
  </label>
}

export default function LateAppealReview({ candidates, onSaved }: {
  candidates: LateAppealCandidate[]
  onSaved: () => Promise<void>
}) {
  const [target, setTarget] = useState<LateAppealCandidate>()
  const [outcome, setOutcome] = useState<LateOutcome>()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    if (!target || !outcome || !note.trim() || busy) return
    setBusy(true)
    try {
      await decideLateAppeal(target.id, outcome, note, true)
      setTarget(undefined)
      await onSaved()
    } catch (e) { setError(e instanceof Error ? e.message : 'บันทึกไม่สำเร็จ') }
    finally { setBusy(false) }
  }
  return <>
    <details className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
      <summary className="cursor-pointer font-semibold text-amber-900">ตรวจคำทักท้วงมาสายย้อนหลังทั้งบริษัท · รอ HR ยืนยัน {candidates.length} รายการ</summary>
      <p className="py-2">เฉพาะรายการที่คืนคะแนนแล้ว ยังไม่ได้ตัดสินผลต่อการมาสาย ระบบจะไม่คืนคะแนนซ้ำ</p>
      <div className="max-h-80 overflow-auto">
        {candidates.map(a => <div key={a.id} className="flex items-center justify-between gap-2 border-t py-2">
          <div><strong>{a.employee_code} · {a.employee_name}</strong> · {a.event_date}
            <div>{a.decision_note || a.reason}</div>
            {a.existing_exemption && <div className="text-emerald-700">มีข้อยกเว้นแล้ว · {a.existing_exemption}</div>}
            {a.cases.length > 0 && <div className="text-red-700">เคสที่เกี่ยวข้อง {a.cases.join(', ')}</div>}
          </div>
          <button type="button" disabled={busy} className="shrink-0 rounded-lg border bg-white px-3 py-2" onClick={() => {
            setTarget(a); setNote(a.decision_note ?? ''); setOutcome(undefined); setError('')
          }}>พิจารณา</button>
        </div>)}
      </div>
    </details>
    <Modal open={!!target} onClose={() => { if (!busy) setTarget(undefined) }} contentClassName="max-w-md">
      {target && <div className="space-y-4 p-5 text-sm">
        <h3 className="pr-10 text-lg font-semibold">ยืนยันผลการมาสายย้อนหลัง</h3>
        <p>{target.employee_code} · {target.employee_name} · {target.event_date}</p>
        <p>คำทักท้วง · {target.reason}</p>
        <p>ผลพิจารณาเดิม · {target.decision_note || 'ไม่มีหมายเหตุ'}</p>
        {target.cases.length > 0 && <p className="text-red-700">เคสที่เกี่ยวข้อง {target.cases.join(', ')}</p>}
        <LateOutcomeSelect value={outcome} onChange={setOutcome} historical />
        <label className="block">เหตุผลหรือหลักฐาน
          <textarea className="mt-1 w-full rounded-lg border p-2" value={note} onChange={e => setNote(e.target.value)} />
        </label>
        {error && <p role="alert" className="text-red-700">{error}</p>}
        <button type="button" className="w-full rounded-lg bg-emerald-700 py-2 text-white disabled:opacity-50"
          disabled={busy || !outcome || !note.trim()} onClick={() => void save()}>
          {busy ? 'กำลังบันทึก...' : 'ยืนยันผลโดยไม่คืนคะแนนซ้ำ'}
        </button>
      </div>}
    </Modal>
  </>
}
