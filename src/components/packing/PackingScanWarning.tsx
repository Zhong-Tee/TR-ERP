import { useEffect, useRef } from 'react'
import { FiAlertTriangle } from 'react-icons/fi'
import Modal from '../ui/Modal'

export type PackingScanWarningReason = 'invalid-item' | 'duplicate-item' | 'parcel-in-item' | 'space'

export type PackingScanWarningDetails = {
  reason: PackingScanWarningReason
  billNo: string
  parcelLabel: string
  scannedCode?: string
}

const messages: Record<PackingScanWarningReason, { title: string; instruction: string }> = {
  'invalid-item': {
    title: 'สแกนผิด — เลข Item UID ไม่ถูกต้อง',
    instruction: 'ระบบยังไม่นับชิ้นนี้ กรุณาตรวจว่าเลขพัสดุบนซองตรงกับบิลด้านล่าง แล้วสแกนบาร์โค้ดบนชิ้นงานอีกครั้ง',
  },
  'duplicate-item': {
    title: 'ชิ้นนี้สแกนแล้ว',
    instruction: 'ระบบไม่ได้นับชิ้นนี้ซ้ำ กรุณาตรวจชิ้นงานและสแกน Item UID ของชิ้นที่ยังไม่ได้สแกน',
  },
  'parcel-in-item': {
    title: 'สแกนเลขพัสดุผิดช่อง',
    instruction: 'ระบบยังไม่นับชิ้นนี้ กรุณาตรวจว่าเลขพัสดุบนซองตรงกับบิลด้านล่าง ก่อนสแกน Item UID บนชิ้นงาน',
  },
  space: {
    title: 'ยังใช้ Spacebar ในขั้นตอนนี้ไม่ได้',
    instruction: 'กรุณาดูบิลบนหน้าจอและตรวจว่าเลขพัสดุบนซองตรงกับบิล จากนั้นสแกนบาร์โค้ดตามขั้นตอนที่เปิดอยู่',
  },
}

export default function PackingScanWarning({
  warning,
  onAcknowledge,
}: {
  warning: PackingScanWarningDetails | null
  onAcknowledge: () => void
}) {
  const acknowledgeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!warning) return
    acknowledgeRef.current?.focus()
    const blockKeyboard = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    window.addEventListener('keydown', blockKeyboard, true)
    window.addEventListener('keyup', blockKeyboard, true)
    return () => {
      window.removeEventListener('keydown', blockKeyboard, true)
      window.removeEventListener('keyup', blockKeyboard, true)
    }
  }, [warning])

  if (!warning) return null
  const { title, instruction } = messages[warning.reason]

  return (
    <Modal
      open
      onClose={onAcknowledge}
      showCloseButton={false}
      role="alertdialog"
      ariaLabelledby="packing-scan-warning-title"
      stackClassName="z-[70]"
      contentClassName="max-w-2xl"
    >
      <div className="border-t-8 border-red-600 bg-white p-5 sm:p-8">
        <div className="flex items-start gap-4">
          <span className="shrink-0 rounded-xl bg-red-100 p-3 text-red-700">
            <FiAlertTriangle aria-hidden="true" className="h-7 w-7" />
          </span>
          <div>
            <h2 id="packing-scan-warning-title" className="text-2xl font-bold text-red-800 sm:text-3xl">{title}</h2>
            <p className="mt-3 text-base leading-relaxed text-slate-700 sm:text-lg">{instruction}</p>
          </div>
        </div>
        <dl className="my-6 space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-base">
          <div className="grid gap-1 sm:grid-cols-[11rem_1fr]">
            <dt className="text-slate-600">บิลที่กำลังแพ็ก</dt>
            <dd className="break-all font-semibold text-slate-900">{warning.billNo}</dd>
          </div>
          <div className="grid gap-1 sm:grid-cols-[11rem_1fr]">
            <dt className="text-slate-600">เลขพัสดุของบิลนี้</dt>
            <dd className="break-all font-semibold text-slate-900">{warning.parcelLabel}</dd>
          </div>
          {warning.scannedCode && (
            <div className="grid gap-1 border-t border-slate-200 pt-3 sm:grid-cols-[11rem_1fr]">
              <dt className="font-medium text-red-800">รหัสที่ยิงเข้ามา</dt>
              <dd className="break-all font-bold text-red-800">{warning.scannedCode}</dd>
            </div>
          )}
        </dl>
        <button
          ref={acknowledgeRef}
          type="button"
          onClick={onAcknowledge}
          className="w-full rounded-xl bg-red-700 px-5 py-4 text-lg font-bold text-white hover:bg-red-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
        >
          รับทราบและกลับไปสแกน
        </button>
      </div>
    </Modal>
  )
}
