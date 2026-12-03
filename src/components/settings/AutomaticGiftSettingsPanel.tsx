import { useEffect, useId, useState } from 'react'
import { FiEdit2, FiImage, FiPlus, FiSearch } from 'react-icons/fi'
import { findConfiguredGiftProduct, splitGiftValues, validateAutomaticGiftRules, type AutomaticGiftRule, type GiftMatch, type GiftProduct } from '../../lib/automaticGiftRules'
import { loadAutomaticGiftSettings } from '../../lib/automaticGiftSettings'
import { supabase } from '../../lib/supabase'
import { fetchAllSupabasePagesResult } from '../../lib/supabasePagination'
import Modal from '../ui/Modal'
import { getProductImageUrl } from '../wms/wmsUtils'

type Choice = { value: string; label: string; detail?: string; image?: string | null }
type Editor = { index: number; rule: AutomaticGiftRule }

const fieldClass = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm'
const buttonClass = 'inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 px-3 py-2 text-sm font-semibold hover:bg-slate-50 disabled:opacity-50'
const primaryClass = 'inline-flex items-center justify-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50'
const sourceLabels = { category: 'หมวดสินค้า', product: 'สินค้า', ink: 'สีหมึก' }
const basisLabels = { unit: 'ต่อหน่วยสินค้า', line: 'ต่อบรรทัดสินค้า' }
const emptyMatch = (): GiftMatch => ({ source: '', giftCode: '', quantity: 1 })
const keyOf = (value: string) => value.trim().toUpperCase()

function ProductImage({ src }: { src?: string | null }) {
  const [failed, setFailed] = useState<string | null>(null)
  return (
    <span className="grid h-11 w-11 shrink-0 place-items-center overflow-hidden rounded-lg border bg-slate-50 text-slate-400" aria-hidden="true">
      {src && failed !== src
        ? <img src={src} alt="" loading="lazy" className="h-full w-full object-contain" onError={() => setFailed(src)} />
        : <FiImage className="h-4 w-4" />}
    </span>
  )
}

function GiftSwitch({ checked, disabled, label, onChange }: {
  checked: boolean; disabled?: boolean; label: string; onChange: (value: boolean) => void
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)} className="inline-flex shrink-0 items-center gap-2 text-sm font-medium disabled:opacity-50">
      <span className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${checked ? 'bg-emerald-600' : 'bg-slate-400'}`}>
        <span className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5' : ''}`} />
      </span>
      <span>{checked ? 'เปิดใช้งาน' : 'ปิดใช้งาน'}</span>
    </button>
  )
}

function ChoicePicker({ label, choices, selected, onChange, single = false, emptyLabel = 'ยังไม่ได้เลือก', images = false }: {
  label: string; choices: Choice[]; selected: string[]; onChange: (values: string[]) => void
  single?: boolean; emptyLabel?: string; images?: boolean
}) {
  const [search, setSearch] = useState('')
  const [limit, setLimit] = useState(40)
  const groupName = useId()
  const isChannelPicker = emptyLabel === 'ทุกช่องทาง'
  const query = keyOf(search)
  const valueSet = new Set(selected.map(keyOf))
  const selectedChoices = selected.map(value => choices.find(choice => keyOf(choice.value) === keyOf(value)) ?? { value, label: value })
  const filtered = choices.filter(choice => keyOf(`${choice.label} ${choice.detail || ''} ${choice.value}`).includes(query))
  const visible = filtered.slice(0, limit)

  return (
    <div className="rounded-lg border border-slate-200 bg-white">
      {!!selectedChoices.length && (
        <ul className="flex flex-wrap gap-2 px-3 pt-3">
          {selectedChoices.map(choice => (
            <li key={choice.value} className="flex min-w-0 items-center gap-2 rounded-lg border bg-slate-50 px-2 py-1 text-sm">
              {images && <ProductImage src={choice.image} />}
              <span>{choice.label}{choice.detail && <span className="block text-xs text-slate-500">{choice.detail}</span>}</span>
              <button type="button" className="ml-1 rounded px-1 text-slate-500 hover:bg-slate-200"
                aria-label={`เอา ${choice.label} ออก`} onClick={() => onChange(selected.filter(value => keyOf(value) !== keyOf(choice.value)))}>×</button>
            </li>
          ))}
        </ul>
      )}
      <details>
        <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">
          {label} <span className="ml-1 font-normal text-slate-500">{selected.length ? `(${selected.length} รายการ)` : emptyLabel}</span>
        </summary>
        <div className="space-y-2 border-t p-3">
          <label className="relative block">
            <FiSearch className="pointer-events-none absolute left-3 top-3 text-slate-400" aria-hidden="true" />
            <input aria-label={`ค้นหา${label}`} placeholder={`ค้นหา${label}`} className={`${fieldClass} pl-9`} value={search}
              onChange={event => { setSearch(event.target.value); setLimit(40) }} />
          </label>
          {isChannelPicker && <button type="button" className={buttonClass} disabled={!selected.length} onClick={() => onChange([])}>ใช้ทุกช่องทาง</button>}
          <div className={isChannelPicker
            ? 'grid max-h-52 grid-cols-2 content-start gap-1 overflow-y-auto rounded-lg border p-1'
            : 'max-h-52 overflow-y-auto rounded-lg border'} role={single ? 'radiogroup' : 'group'} aria-label={label}>
            {visible.map(choice => (
              <label key={choice.value} className={`flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-slate-50 ${isChannelPicker ? 'rounded-md border' : 'border-b last:border-0'}`}>
                <input type={single ? 'radio' : 'checkbox'} name={single ? groupName : undefined} checked={valueSet.has(keyOf(choice.value))}
                  onChange={event => onChange(single ? [choice.value] : event.target.checked
                    ? [...selected, choice.value] : selected.filter(value => keyOf(value) !== keyOf(choice.value)))} />
                {images && <ProductImage src={choice.image} />}
                <span className="min-w-0 break-words">{choice.label}{choice.detail && (!isChannelPicker || choice.detail !== choice.label) && <span className="block text-xs text-slate-500">{choice.detail}</span>}</span>
              </label>
            ))}
            {!visible.length && <p className="col-span-full p-3 text-sm text-slate-500">ไม่พบรายการ</p>}
            {filtered.length > limit && <button type="button" className="col-span-full w-full p-2 text-sm font-semibold text-blue-700"
              onClick={() => setLimit(limit + 40)}>แสดงเพิ่ม</button>}
          </div>
        </div>
      </details>
    </div>
  )
}

export default function AutomaticGiftSettingsPanel() {
  const [rules, setRules] = useState<AutomaticGiftRule[]>([])
  const [products, setProducts] = useState<GiftProduct[]>([])
  const [channels, setChannels] = useState<Choice[]>([])
  const [inks, setInks] = useState<Choice[]>([])
  const [version, setVersion] = useState<number | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    let cancelled = false
    Promise.all([
      loadAutomaticGiftSettings(),
      fetchAllSupabasePagesResult<GiftProduct>((from, to) => supabase.from('pr_products')
        .select('id, product_code, product_name, product_category').eq('is_active', true)
        .in('product_type', ['FG', 'PP']).order('id').range(from, to)),
      supabase.from('channels').select('channel_code, channel_name').order('channel_name'),
      supabase.from('ink_types').select('ink_name').order('ink_name'),
    ]).then(([settings, productResult, channelResult, inkResult]) => {
      if (cancelled) return
      const failure = productResult.error || channelResult.error || inkResult.error
      if (failure) throw failure
      setProducts(productResult.data || [])
      setChannels((channelResult.data || []).map(channel => ({ value: channel.channel_code, label: channel.channel_name || channel.channel_code, detail: channel.channel_code })))
      setInks([...new Set((inkResult.data || []).map(ink => ink.ink_name))].map(name => ({ value: name, label: name })))
      setRules(settings.rules)
      setVersion(settings.version)
    }).catch(() => { if (!cancelled) setError('โหลดการตั้งค่าของแถมอัตโนมัติไม่สำเร็จ') })
    return () => { cancelled = true }
  }, [])

  const productChoices = products.flatMap(product => product.product_code ? [{
    value: product.product_code, label: product.product_name, detail: product.product_code, image: getProductImageUrl(product.product_code),
  }] : [])
  const categoryNames = new Map(products.flatMap(product => product.product_category
    ? [[keyOf(product.product_category), product.product_category] as const] : []))
  const sources: Record<AutomaticGiftRule['kind'], Choice[]> = {
    product: productChoices,
    category: [...categoryNames.values()].sort((a, b) => a.localeCompare(b, 'th')).map(label => ({ value: label, label })),
    ink: inks,
  }

  function openEditor(index: number) {
    setError('')
    setSaved(false)
    setEditor({ index, rule: rules[index] || { name: '', enabled: false, kind: 'product', basis: 'unit', channels: [], matches: [emptyMatch()] } })
  }

  function closeEditor() {
    if (saving) return
    setEditor(null)
    setError('')
  }

  function updateRule(patch: Partial<AutomaticGiftRule>) {
    setEditor(current => current && { ...current, rule: { ...current.rule, ...patch } })
    setError('')
  }

  function updateMatch(index: number, patch: Partial<GiftMatch>) {
    if (!editor) return
    updateRule({ matches: editor.rule.matches.map((match, i) => i === index ? { ...match, ...patch } : match) })
  }

  async function saveRule(index: number, rule: AutomaticGiftRule) {
    if (version === null || saving) return
    setSaved(false)
    setError('')
    const invalid = validateAutomaticGiftRules([rule])
    if (invalid) { setError(invalid); return }
    if (rule.enabled && rule.matches.some(match => !findConfiguredGiftProduct(products, match))) {
      setError(`${rule.name}: กรุณาเลือกของแถมที่เปิดใช้งาน`)
      return
    }
    const nextRules = [...rules]
    nextRules[index] = rule
    setSaving(true)
    try {
      const { data, error: updateError } = await supabase.from('or_automatic_gift_settings')
        .update({ rules: nextRules, version: version + 1 }).eq('id', 1).eq('version', version)
        .select('version').maybeSingle()
      if (updateError) throw updateError
      if (!data) {
        setError('บันทึกไม่ได้ เนื่องจากสิทธิ์ไม่เพียงพอหรือมีผู้แก้ไขการตั้งค่าระหว่างนี้ กรุณาเปิดแท็บใหม่เพื่อตรวจสอบ')
        return
      }
      setVersion(data.version)
      setRules(nextRules)
      setSaved(true)
      setEditor(null)
    } catch {
      setError('บันทึกการตั้งค่าของแถมอัตโนมัติไม่สำเร็จ')
    } finally {
      setSaving(false)
    }
  }

  const draft = editor?.rule
  const errorNotice = error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>

  return (
    <section className="space-y-4 rounded-xl border bg-white p-4" aria-label="ตั้งค่าของแถมอัตโนมัติ">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-slate-900">กติกาของแถมอัตโนมัติ{version !== null && <span className="ml-2 text-sm font-normal text-slate-500">{rules.length} กติกา</span>}</h2>
        {version !== null && <button type="button" className={primaryClass} disabled={saving} onClick={() => openEditor(rules.length)}><FiPlus /> เพิ่มกติกา</button>}
      </div>
      {!editor && errorNotice}
      {saved && <p role="status" className="text-sm text-emerald-700">บันทึกการตั้งค่าแล้ว</p>}
      {version === null && !error && <p role="status">กำลังโหลดการตั้งค่าของแถม…</p>}
      {version !== null && rules.length === 0 && <p className="rounded-lg border border-dashed p-4 text-sm text-slate-500">ยังไม่มีกติกาของแถมอัตโนมัติ</p>}
      <ul className="space-y-3">
        {rules.map((rule, index) => (
          <li key={index} className="rounded-xl border border-slate-200 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="font-bold text-slate-900">{rule.name}</h3>
                <p className="mt-1 text-sm text-slate-600">{sourceLabels[rule.kind]} · {basisLabels[rule.basis]}</p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <GiftSwitch checked={rule.enabled} disabled={saving} label={`เปิดใช้งาน ${rule.name}`}
                  onChange={enabled => void saveRule(index, { ...rule, enabled })} />
                <button type="button" className={buttonClass} disabled={saving} onClick={() => openEditor(index)} aria-label={`แก้ไข ${rule.name}`}><FiEdit2 /> แก้ไข</button>
              </div>
            </div>
            <p className="mt-2 text-sm text-slate-600">ช่องทาง {rule.channels.length ? rule.channels.map(value => channels.find(channel => keyOf(channel.value) === keyOf(value))?.label || value).join(' · ') : 'ทุกช่องทาง'}</p>
            <ul className="mt-3 divide-y rounded-lg bg-slate-50 px-3">
              {rule.matches.map((match, matchIndex) => {
                const gift = findConfiguredGiftProduct(products, match)
                return (
                  <li key={matchIndex} className="grid gap-2 py-2.5 md:grid-cols-2 md:items-center">
                    <span className="text-sm text-slate-700">{splitGiftValues(match.source).map(value =>
                      sources[rule.kind].find(choice => keyOf(choice.value) === value)?.label || value).join(' · ')}</span>
                    <div className="flex items-center gap-2">
                      <ProductImage src={getProductImageUrl(gift?.product_code)} />
                      <div className="min-w-0 text-sm">
                        <p className="font-medium">แถม {gift?.product_name || match.giftName || match.giftCode} × {match.quantity}</p>
                        <p className="text-xs text-slate-500">{gift?.product_code || match.giftCode}{!gift && ' · สินค้าไม่พร้อมใช้งาน'}</p>
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
          </li>
        ))}
      </ul>
      <Modal open={!!draft} onClose={closeEditor} showCloseButton={!saving} contentClassName="max-w-4xl" ariaLabelledby="automatic-gift-editor-title">
        {editor && draft && <form className="space-y-4 p-4 sm:p-6" onSubmit={event => { event.preventDefault(); void saveRule(editor.index, draft) }}>
          <h2 id="automatic-gift-editor-title" className="pr-10 text-lg font-bold">{editor.index === rules.length ? 'เพิ่มกติกาของแถม' : 'แก้ไขกติกาของแถม'}</h2>
          {errorNotice}
          <fieldset disabled={saving} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">ชื่อกติกา<input className={fieldClass} value={draft.name} onChange={event => updateRule({ name: event.target.value })} /></label>
              <label className="text-sm">เงื่อนไข<select className={fieldClass} value={draft.kind} onChange={event => {
                const kind = event.target.value as AutomaticGiftRule['kind']
                updateRule({ kind, matches: draft.matches.map(match => ({ ...match, source: '' })) })
              }}>
                {Object.entries(sourceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></label>
              <label className="text-sm">คำนวณจำนวนแถม<select className={fieldClass} value={draft.basis} onChange={event => updateRule({ basis: event.target.value as AutomaticGiftRule['basis'] })}>
                {Object.entries(basisLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select></label>
              <div className="flex items-end pb-2"><GiftSwitch checked={draft.enabled} label="เปิดใช้งานกติกา" onChange={enabled => updateRule({ enabled })} /></div>
            </div>
            <ChoicePicker label="ช่องทาง" choices={channels} selected={draft.channels} emptyLabel="ทุกช่องทาง" onChange={values => updateRule({ channels: values })} />
            {draft.matches.map((match, index) => {
              const gift = findConfiguredGiftProduct(products, match)
              return (
                <div key={index} className="space-y-3 rounded-xl border bg-slate-50 p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <ChoicePicker key={draft.kind} label={sourceLabels[draft.kind]} choices={sources[draft.kind]} images={draft.kind === 'product'}
                      selected={splitGiftValues(match.source)} onChange={values => updateMatch(index, { source: values.join(',') })} />
                    <ChoicePicker label="สินค้าของแถม" choices={productChoices} single images selected={gift?.product_code ? [gift.product_code] : match.giftCode ? [match.giftCode] : []}
                      onChange={values => updateMatch(index, { giftCode: values[0] || '', giftName: undefined })} />
                  </div>
                  <div className="flex flex-wrap items-end justify-between gap-2">
                    <label className="w-36 text-sm">จำนวนแถม<input className={fieldClass} type="number" step="1" min="1" value={match.quantity}
                      onChange={event => updateMatch(index, { quantity: Number(event.target.value) })} /></label>
                    {draft.matches.length > 1 && <button type="button" className={buttonClass}
                      onClick={() => updateRule({ matches: draft.matches.filter((_, i) => i !== index) })}>เอาเงื่อนไขออก</button>}
                  </div>
                </div>
              )
            })}
            <button type="button" className={buttonClass} onClick={() => updateRule({ matches: [...draft.matches, emptyMatch()] })}><FiPlus /> เพิ่มเงื่อนไข</button>
            <div className="flex justify-end gap-2 border-t pt-4">
              <button type="button" className={buttonClass} onClick={closeEditor}>ยกเลิก</button>
              <button type="submit" className={primaryClass}>{saving ? 'กำลังบันทึก…' : 'บันทึกกติกา'}</button>
            </div>
          </fieldset>
        </form>}
      </Modal>
    </section>
  )
}
