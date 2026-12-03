import { useCallback, useId, useRef, useState, type ReactNode } from 'react'
import { COVER_PATTERNS, COVER_PRODUCT_CODE, readCoverPattern, type CoverPattern } from '../../lib/coverPatterns'
import { supabase } from '../../lib/supabase'
import Modal from './Modal'

function CoverImage({ code, className }: { code: CoverPattern; className: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <span className="text-xs text-gray-500">เปิดรูปปก {code} ไม่ได้</span>
  const { data } = supabase.storage.from('product-images').getPublicUrl(`covers/${COVER_PRODUCT_CODE}/${code}.png`)
  return <img src={data.publicUrl} alt={`ปก ${code}`} className={className} loading="lazy" onError={() => setFailed(true)} />
}

function CoverDialog({ label, thumbnail, title, children }: { label: string; thumbnail?: ReactNode; title: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const previousInput = useRef<HTMLElement | null>(null)
  const titleId = useId()
  const focusDialog = useCallback((node: HTMLDivElement | null) => { node?.focus() }, [])

  function close() {
    setOpen(false)
    const input = previousInput.current
    if (input?.isConnected && !input.matches(':disabled')) input.focus()
    else trigger.current?.focus()
    previousInput.current = null
  }

  return (
    <div
      className="mt-1"
      data-cover-control
      onKeyDown={(event) => {
        if (!open) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
        }
        if (event.key === 'Tab') {
          const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-modal-content] button:not(:disabled)')
          const first = buttons[0]
          const last = buttons[buttons.length - 1]
          const target = event.target as HTMLElement
          if (!target.closest('[data-modal-content]') || target.matches('[data-cover-dialog]') ||
            (event.shiftKey ? target === first : target === last)) {
            event.preventDefault()
            const nextButton = event.shiftKey ? last : first
            nextButton?.focus()
          }
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        className={`inline-flex flex-col items-center gap-1 rounded border border-blue-200 px-2 py-1 text-xs text-blue-700 hover:bg-blue-50 ${thumbnail ? '' : 'w-full'}`}
        onPointerDown={() => {
          const active = document.activeElement
          previousInput.current = active instanceof HTMLElement && active.matches('input, textarea') ? active : null
        }}
        onClick={() => setOpen(true)}
      >
        {thumbnail}
        {thumbnail ? title : label}
      </button>
      <Modal open={open} onClose={close} ariaLabelledby={titleId} contentClassName="max-w-lg">
        <div
          ref={focusDialog}
          tabIndex={-1}
          data-cover-dialog
          className="space-y-3 p-4 outline-none"
        >
          <h2 id={titleId} className="pr-10 text-base font-semibold">{title}</h2>
          {children(close)}
        </div>
      </Modal>
    </div>
  )
}

export function CoverPatternPicker({ notes, onSelect }: { notes: string; onSelect: (code: CoverPattern) => void }) {
  const { code: currentCode } = readCoverPattern(notes)
  return (
    <CoverDialog label="เลือกลายปก" title="เลือกลายปก">
      {(close) => (
        <div className="grid grid-cols-3 gap-2">
          {COVER_PATTERNS.map((code) => (
            <button
              key={code}
              type="button"
              aria-label={`เลือกปก ${code}`}
              aria-pressed={currentCode === code}
              className={`flex flex-col items-center gap-1 rounded border p-2 text-sm hover:bg-blue-50 ${currentCode === code ? 'border-blue-600 bg-blue-50' : 'border-gray-200'}`}
              onClick={() => { onSelect(code); close() }}
            >
              <CoverImage code={code} className="h-24 w-full object-contain" />
              {code}
            </button>
          ))}
        </div>
      )}
    </CoverDialog>
  )
}

export function CoverPatternPreview({
  productCode,
  notes,
  largeThumbnail = false,
}: {
  productCode?: string | null
  notes?: string | null
  largeThumbnail?: boolean
}) {
  if (productCode !== COVER_PRODUCT_CODE || !notes) return null
  const { code, ambiguous } = readCoverPattern(notes)
  if (ambiguous) return <div className="text-xs text-amber-700">พบหลายรหัสปก กรุณาตรวจสอบหมายเหตุ</div>
  if (!code) return null

  return (
    <CoverDialog
      key={code}
      label={`ดูรูปปก ${code} ขนาดใหญ่`}
      title={`ปก ${code}`}
      thumbnail={
        <CoverImage
          code={code}
          className={`rounded bg-white object-contain ${largeThumbnail ? 'h-28 w-28' : 'h-16 w-16'}`}
        />
      }
    >
      {() => <CoverImage code={code} className="mx-auto max-h-[65vh] w-full object-contain" />}
    </CoverDialog>
  )
}
