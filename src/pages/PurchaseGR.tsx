import { useSearchParams } from 'react-router-dom'
import { useMenuAccess } from '../contexts/MenuAccessContext'
import ReceivingCaseForm from '../components/purchase/ReceivingCaseForm'
import GRStockContext from '../components/purchase/GRStockContext'
import PurchaseFreightModal, { FREIGHT_LABELS } from '../components/purchase/PurchaseFreightModal'
import { loadGRCurrentStock } from '../lib/grCurrentStock'
import type { GRCurrentStock } from '../lib/grCurrentStock'
import { useEffect, useMemo, useRef, useState } from 'react'
import Modal from '../components/ui/Modal'
import { useWmsModal } from '../components/wms/useWmsModal'
import { useAuthContext } from '../contexts/AuthContext'
import type { InventoryGR, InventoryPO, POShipmentEntry } from '../types'
import {
  loadGRList,
  loadGRDetail,
  loadPODetail,
  cancelGoodsReceipt,
  loadPOsForGR,
  loadPOItemsForGR,
  receiveGR,
  loadUserDisplayNames,
  updatePOExpectedArrivalDate,
  updatePOShipmentEntries,
  updatePOReceivingNote,
} from '../lib/purchaseApi'
import { getPublicUrl } from '../lib/qcApi'
import { supabase } from '../lib/supabase'

const STATUS_MAP: Record<string, { label: string; color: string }> = {
  pending: { label: 'รอรับ', color: 'bg-yellow-100 text-yellow-800' },
  partial: { label: 'รับบางส่วน', color: 'bg-orange-100 text-orange-800' },
  received: { label: 'รับครบ', color: 'bg-green-100 text-green-800' },
  cancelled: { label: 'ยกเลิก', color: 'bg-red-100 text-red-800' },
}

const CLOSED_PO_RESOLUTION_MAP: Record<string, { label: string; color: string }> = {
  refund: { label: 'คืนเงิน', color: 'bg-blue-100 text-blue-800' },
  wrong_item: { label: 'สินค้าผิด', color: 'bg-amber-100 text-amber-800' },
  vendor_refused: { label: 'ผู้ขายไม่รับผิดชอบ', color: 'bg-red-100 text-red-800' },
  cancelled: { label: 'ยกเลิก', color: 'bg-red-100 text-red-800' },
}

const FINANCIAL_VISIBLE_ROLES = ['superadmin', 'admin', 'account']

function getGRDisplayStatus(gr: InventoryGR) {
  if (gr.status === 'cancelled') return STATUS_MAP.cancelled
  const poStatus = (gr.inv_po as any)?.status
  const poItems = ((gr.inv_po as any)?.inv_po_items || []) as Array<{ resolution_type?: string | null }>
  if (poStatus === 'closed') {
    const types = [...new Set(poItems.map((i) => i?.resolution_type).filter(Boolean) as string[])]
    if (types.length === 1) {
      return CLOSED_PO_RESOLUTION_MAP[types[0]] || { label: 'ปิด PO', color: 'bg-gray-100 text-gray-700' }
    }
    if (types.length > 1) {
      const labels = types.map((t) => CLOSED_PO_RESOLUTION_MAP[t]?.label || t)
      return { label: labels.join('/'), color: 'bg-purple-100 text-purple-800' }
    }
    return { label: 'ปิด PO', color: 'bg-gray-100 text-gray-700' }
  }
  return STATUS_MAP[gr.status] || { label: gr.status, color: 'bg-gray-100 text-gray-700' }
}

interface ReceiveItem {
  product_id: string
  product_code: string
  product_name: string
  unit_name: string
  qty_ordered: number
  qty_received: number | ''
  qty_already_received: number
  shortage_note: string
  item_note?: string
  current_stock?: GRCurrentStock
  stock_unit_name: string
  images: ReceiveItemImageDraft[]
}

interface ReceiveItemImageDraft {
  id: string
  file: File
  previewUrl: string
}

interface PendingImageSelection {
  itemIndex: number
  drafts: ReceiveItemImageDraft[]
}

interface ShipmentEntryDraft {
  id: string
  vehicle_number: string
  tracking_number: string
  box_count: string
}

const DAY_MS = 24 * 60 * 60 * 1000
const GR_ITEM_IMAGES_BUCKET = 'gr-item-images'
const MAX_ITEM_IMAGES = 5

function toDateOnly(value?: string | null) {
  if (!value) return null
  const dateOnly = String(value).split('T')[0]
  const parsed = new Date(`${dateOnly}T00:00:00`)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function formatDateThai(value?: string | null) {
  const d = toDateOnly(value)
  if (!d) return '-'
  return d.toLocaleDateString('th-TH', { day: '2-digit', month: 'short', year: 'numeric' })
}

function formatMoney(value?: number | null, minimumFractionDigits = 2, maximumFractionDigits = minimumFractionDigits) {
  if (value == null || Number.isNaN(Number(value))) return '-'
  return Number(value).toLocaleString(undefined, { minimumFractionDigits, maximumFractionDigits })
}

function formatTotalPerPiece(total?: number | null, perPiece?: number | null) {
  if (total == null && perPiece == null) return '-'
  return `${formatMoney(total, 2, 2)} / ${formatMoney(perPiece, 2, 4)} บาท`
}

function freightEstimate(total: number | null | undefined, quantity: number) {
  if (total == null) return 'รอกรอก'
  return quantity > 0 ? `${formatMoney(Number(total))} บาท · ${formatMoney(Number(total) / quantity, 2, 4)} บาท/ชิ้น` : `${formatMoney(Number(total))} บาท`
}

function getEtaMeta(value?: string | null) {
  const eta = toDateOnly(value)
  if (!eta) {
    return { label: 'ไม่ระบุวันที่เข้า', color: 'bg-gray-100 text-gray-600', sortValue: 999999 }
  }
  const today = toDateOnly(new Date().toISOString())!
  const daysDiff = Math.round((eta.getTime() - today.getTime()) / DAY_MS)
  if (daysDiff < 0) {
    return { label: `เลยกำหนด ${Math.abs(daysDiff)} วัน`, color: 'bg-red-100 text-red-700', sortValue: daysDiff }
  }
  if (daysDiff === 0) {
    return { label: 'กำหนดเข้า: วันนี้', color: 'bg-orange-100 text-orange-700', sortValue: daysDiff }
  }
  if (daysDiff <= 3) {
    return { label: `ใกล้ถึง: อีก ${daysDiff} วัน`, color: 'bg-amber-100 text-amber-700', sortValue: daysDiff }
  }
  return { label: `อีก ${daysDiff} วัน`, color: 'bg-red-100 text-red-700', sortValue: daysDiff }
}

function getPOSellerType(po: InventoryPO): 'thailand' | 'foreign' {
  return po.pr_sellers?.seller_type === 'thailand' ? 'thailand' : 'foreign'
}

function getPOShipmentEntries(po?: { shipment_entries?: POShipmentEntry[] | null; tracking_number?: string | null } | null): POShipmentEntry[] {
  const entries = Array.isArray(po?.shipment_entries) ? po.shipment_entries : []
  if (entries.length > 0) return entries
  return po?.tracking_number
    ? [{ vehicle_number: '', tracking_number: po.tracking_number, box_count: 0 }]
    : []
}

function ShipmentEntriesDisplay({ po, compact = false, twoColumns = false }: {
  po?: { shipment_entries?: POShipmentEntry[] | null; tracking_number?: string | null } | null
  compact?: boolean
  twoColumns?: boolean
}) {
  const entries = getPOShipmentEntries(po)
  if (entries.length === 0) return <span className="text-gray-400">-</span>
  return (
    <div className={`${twoColumns && entries.length > 1 ? 'grid grid-cols-2 gap-x-2 gap-y-1.5' : 'space-y-1.5'} min-w-0 [overflow-wrap:anywhere]`}>
      {entries.map((entry, index) => (
        <div key={`${entry.vehicle_number}-${entry.tracking_number}-${index}`} className={`${compact ? 'text-xs' : 'text-[12px]'} min-w-0 leading-snug`}>
          <div className="text-[12px] break-words font-semibold text-violet-700">{entry.tracking_number || '-'}</div>
          {(entry.vehicle_number || entry.box_count > 0) && (
            <div className="mt-0.5 break-words text-[11px] font-normal text-gray-600">
              {entry.vehicle_number || '-'}{' '}
              <span className="whitespace-nowrap">· {entry.box_count > 0 ? entry.box_count.toLocaleString() : '-'} ลัง</span>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function getStoragePublicUrl(bucket: string | undefined, path: string | undefined) {
  if (!path) return ''
  const { data } = supabase.storage.from(bucket || GR_ITEM_IMAGES_BUCKET).getPublicUrl(path)
  return data.publicUrl
}

export default function PurchaseGR() {
  const [searchParams] = useSearchParams()
  const { hasAccess } = useMenuAccess()
  const { user } = useAuthContext()
  const { showMessage, showConfirm, MessageModal, ConfirmModal } = useWmsModal({ showCancelButton: false })
  const canSeeFinancial = FINANCIAL_VISIBLE_ROLES.includes(user?.role || '')
  const canCancelPO = canSeeFinancial || user?.role === 'manager'
  const canCancelGR = canCancelPO || user?.role === 'store'
  const canSeeShipping = Boolean(user)
  /** role มือถือที่รับสินค้า (picker/manager/auditor) ให้กรอกค่าขนส่งในประเทศตอน GR ได้ด้วย */
  const canEnterGrShipping = canSeeFinancial || ['picker', 'manager', 'auditor'].includes(user?.role || '')
  /** ฝังใน Manager mobile (พื้นหลัง slate-900) — โทนมืด; picker ใช้ธีมสว่างตามแอป (bg-gray-50) */
  const embedDark = user?.role === 'manager'

  const [grs, setGrs] = useState<InventoryGR[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  const [search, setSearch] = useState(() => searchParams.get('search') || '')
  const [dateFrom, setDateFrom] = useState(() => searchParams.has('search') ? '' : new Date().toISOString().split('T')[0])
  const [dateTo, setDateTo] = useState(() => searchParams.has('search') ? '' : new Date().toISOString().split('T')[0])

  const [newPOs, setNewPOs] = useState<InventoryPO[]>([])
  const [partialPOs, setPartialPOs] = useState<InventoryPO[]>([])

  const [receiveOpen, setReceiveOpen] = useState(false)
  const [casePO, setCasePO] = useState<InventoryPO | null>(null)
  const [selectedPO, setSelectedPO] = useState<InventoryPO | null>(null)
  const [isFollowUp, setIsFollowUp] = useState(false)
  const [receiveItems, setReceiveItems] = useState<ReceiveItem[]>([])
  const [domCompany, setDomCompany] = useState('')
  const [domCost, setDomCost] = useState('')
  const [grNote, setGrNote] = useState('')
  const [noteSaving, setNoteSaving] = useState(false)
  const [shipmentEntries, setShipmentEntries] = useState<ShipmentEntryDraft[]>([])
  const [trackingSaving, setTrackingSaving] = useState(false)
  const [shortageNote, setShortageNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [shippingExpanded, setShippingExpanded] = useState(false)

  const [userMap, setUserMap] = useState<Record<string, string>>({})

  const [viewing, setViewing] = useState<InventoryGR | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [cancelOpen, setCancelOpen] = useState(false)
  const [cancelPO, setCancelPO] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [cancelError, setCancelError] = useState('')
  const [cancelSaving, setCancelSaving] = useState(false)
  const [freightEditor, setFreightEditor] = useState<{ po: InventoryPO; gr?: InventoryGR } | null>(null)
  const [freightLoading, setFreightLoading] = useState(false)
  const posCacheRef = useRef<{ newPOs: InventoryPO[]; partialPOs: InventoryPO[] } | null>(null)
  const receiveItemsRef = useRef<ReceiveItem[]>([])
  const pendingImageSelectionRef = useRef<PendingImageSelection | null>(null)
  const [pendingImageSelection, setPendingImageSelection] = useState<PendingImageSelection | null>(null)
  const [zoomGallery, setZoomGallery] = useState<{ images: string[]; index: number } | null>(null)
  const [etaEditOpen, setEtaEditOpen] = useState(false)
  const [etaEditPO, setEtaEditPO] = useState<InventoryPO | null>(null)
  const [etaEditDate, setEtaEditDate] = useState('')
  const [etaSaving, setEtaSaving] = useState(false)
  const [mobileSection, setMobileSection] = useState<'receive' | 'list'>('receive')

  const [debouncedSearch, setDebouncedSearch] = useState(search)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 400)
    return () => clearTimeout(timer)
  }, [search])

  useEffect(() => { loadAll() }, [statusFilter, typeFilter, debouncedSearch, dateFrom, dateTo])

  useEffect(() => {
    receiveItemsRef.current = receiveItems
  }, [receiveItems])

  useEffect(() => {
    pendingImageSelectionRef.current = pendingImageSelection
  }, [pendingImageSelection])

  const activeZoomImageUrl = zoomGallery ? zoomGallery.images[zoomGallery.index] : null

  function openZoomGallery(images: string[], startIndex = 0) {
    const filtered = images.filter((img) => !!img)
    if (filtered.length === 0) return
    const safeIndex = Math.min(Math.max(startIndex, 0), filtered.length - 1)
    setZoomGallery({ images: filtered, index: safeIndex })
  }

  function closeZoomGallery() {
    setZoomGallery(null)
  }

  function moveZoomGallery(step: -1 | 1) {
    setZoomGallery((prev) => {
      if (!prev || prev.images.length <= 1) return prev
      const nextIndex = (prev.index + step + prev.images.length) % prev.images.length
      return { ...prev, index: nextIndex }
    })
  }

  useEffect(() => {
    return () => {
      revokeDraftImages(receiveItemsRef.current)
      if (pendingImageSelectionRef.current) {
        revokeImageDraftList(pendingImageSelectionRef.current.drafts)
      }
    }
  }, [])

  useEffect(() => {
    const uid = viewing?.received_by
    if (!uid || userMap[uid]) return
    let isMounted = true
    loadUserDisplayNames([uid])
      .then((names) => {
        if (!isMounted) return
        const displayName = names?.[uid]
        if (displayName) {
          setUserMap((prev) => ({ ...prev, [uid]: displayName }))
        }
      })
      .catch((e) => {
        console.error('Load received_by display name failed:', e)
      })
    return () => {
      isMounted = false
    }
  }, [viewing?.received_by, userMap])

  async function loadAll(forceRefreshPOs = false) {
    setLoading(true)
    try {
      const [grData, poData] = await Promise.all([
        loadGRList({ status: statusFilter, search: debouncedSearch, dateFrom: dateFrom || undefined, dateTo: dateTo || undefined }, canSeeFinancial),
        (!forceRefreshPOs && posCacheRef.current) ? Promise.resolve(posCacheRef.current) : loadPOsForGR(),
      ])
      const filtered = typeFilter !== 'all'
        ? grData.filter((gr: any) => gr.inv_po?.inv_pr?.pr_type === typeFilter)
        : grData
      setGrs(filtered)
      posCacheRef.current = poData
      setNewPOs(poData.newPOs)
      setPartialPOs(poData.partialPOs)

      const uids = grData.map((gr: any) => gr.received_by).filter(Boolean)
      if (uids.length) {
        const names = await loadUserDisplayNames(uids)
        setUserMap((prev) => ({ ...prev, ...names }))
      }
      window.dispatchEvent(new CustomEvent('purchase-badge-refresh'))
    } catch (e) {
      console.error('Load GR failed:', e)
    } finally {
      setLoading(false)
    }
  }

  async function openReceive(po: InventoryPO, followUp: boolean) {
    revokeDraftImages(receiveItems)
    closePendingImageSelection()
    setSelectedPO(po)
    setIsFollowUp(followUp)
    setDomCompany('')
    setDomCost('')
    setGrNote(po.receiving_note || '')
    const existingEntries = getPOShipmentEntries(po)
    setShipmentEntries((existingEntries.length > 0 ? existingEntries : [{ vehicle_number: '', tracking_number: '', box_count: 0 }]).map((entry) => ({
      id: crypto.randomUUID(),
      vehicle_number: entry.vehicle_number || '',
      tracking_number: entry.tracking_number || '',
      box_count: entry.box_count > 0 ? String(entry.box_count) : '',
    })))
    setShortageNote('')
    setShippingExpanded(false)

    try {
      const poItems = await loadPOItemsForGR(po.id)
      const items: ReceiveItem[] = poItems
        .filter((item: any) => {
          if (!followUp) return true
          const alreadyReceived = Number(item.qty_received_total) || 0
          const resolvedQty = Number(item.resolution_qty) || 0
          const remaining = Number(item.qty) - alreadyReceived - resolvedQty
          return remaining > 0
        })
        .map((item: any) => {
          const alreadyReceived = Number(item.qty_received_total) || 0
          const resolvedQty = Number(item.resolution_qty) || 0
          const remaining = Math.max(Number(item.qty) - alreadyReceived - resolvedQty, 0)
          return {
            product_id: item.product_id,
            product_code: item.pr_products?.product_code || '',
            product_name: item.pr_products?.product_name || '',
            unit_name: item.unit || item.pr_products?.unit_name || 'ชิ้น',
            stock_unit_name: item.pr_products?.unit_name || item.unit || 'ชิ้น',
            qty_ordered: remaining,
            qty_received: remaining,
            qty_already_received: alreadyReceived,
            shortage_note: '',
            item_note: item.note || '',
            images: [],
          }
        })
      const stock = await loadGRCurrentStock(items.map(item => item.product_id))
      setReceiveItems(items.map(item => ({ ...item, current_stock: stock[item.product_id] })))
      setReceiveOpen(true)
    } catch (e) {
      console.error(e)
      showMessage({ title: 'เกิดข้อผิดพลาด', message: 'โหลดรายการ PO ไม่สำเร็จ' })
    }
  }

  function updateReceiveItem(index: number, patch: Partial<ReceiveItem>) {
    setReceiveItems((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item))
    )
  }

  function setReceiveQtyFromInput(index: number, value: string) {
    if (value === '') {
      updateReceiveItem(index, { qty_received: '' })
      return
    }
    updateReceiveItem(index, { qty_received: Number(value) || 0 })
  }

  function revokeDraftImages(items: ReceiveItem[]) {
    items.forEach((item) => {
      item.images.forEach((img) => URL.revokeObjectURL(img.previewUrl))
    })
  }

  function revokeImageDraftList(images: ReceiveItemImageDraft[]) {
    images.forEach((img) => URL.revokeObjectURL(img.previewUrl))
  }

  function closePendingImageSelection() {
    if (pendingImageSelection) {
      revokeImageDraftList(pendingImageSelection.drafts)
    }
    setPendingImageSelection(null)
  }

  function clearReceiveDraft() {
    revokeDraftImages(receiveItems)
    closePendingImageSelection()
    setReceiveItems([])
    setReceiveOpen(false)
    setSelectedPO(null)
  }

  function openEtaEdit(po: InventoryPO) {
    setEtaEditPO(po)
    setEtaEditDate(po.expected_arrival_date ? String(po.expected_arrival_date).split('T')[0] : '')
    setEtaEditOpen(true)
  }

  async function saveEtaEdit() {
    if (!etaEditPO) return
    if (!etaEditDate) {
      showMessage({ message: 'กรุณาเลือกวันที่กำหนดเข้า' })
      return
    }
    setEtaSaving(true)
    try {
      await updatePOExpectedArrivalDate({
        poId: etaEditPO.id,
        expectedArrivalDate: etaEditDate,
        userId: user?.id,
      })
      setEtaEditOpen(false)
      setEtaEditPO(null)
      await loadAll(true)
    } catch (e: any) {
      showMessage({ title: 'เกิดข้อผิดพลาด', message: 'แก้ไขกำหนดเข้าไม่สำเร็จ: ' + (e?.message || e) })
    } finally {
      setEtaSaving(false)
    }
  }

  function updateShipmentEntry(id: string, patch: Partial<Omit<ShipmentEntryDraft, 'id'>>) {
    setShipmentEntries((prev) => prev.map((entry) => entry.id === id ? { ...entry, ...patch } : entry))
  }

  function addShipmentEntry() {
    setShipmentEntries((prev) => [...prev, {
      id: crypto.randomUUID(),
      vehicle_number: '',
      tracking_number: '',
      box_count: '',
    }])
  }

  function removeShipmentEntry(id: string) {
    setShipmentEntries((prev) => prev.length === 1
      ? [{ id: crypto.randomUUID(), vehicle_number: '', tracking_number: '', box_count: '' }]
      : prev.filter((entry) => entry.id !== id))
  }

  async function saveShipmentEntries() {
    if (!selectedPO) return
    const nonEmptyEntries = shipmentEntries.filter((entry) =>
      entry.vehicle_number.trim() || entry.tracking_number.trim() || entry.box_count.trim()
    )
    const invalidIndex = nonEmptyEntries.findIndex((entry) =>
      !entry.vehicle_number.trim() ||
      !entry.tracking_number.trim() ||
      !Number.isInteger(Number(entry.box_count)) ||
      Number(entry.box_count) <= 0
    )
    if (invalidIndex >= 0) {
      showMessage({
        title: 'กรอกข้อมูลไม่ครบ',
        message: `รายการที่ ${invalidIndex + 1} ต้องระบุเลขรถ เลขพัสดุ และจำนวนลังเป็นจำนวนเต็มมากกว่า 0`,
      })
      return
    }
    setTrackingSaving(true)
    try {
      await updatePOShipmentEntries({
        poId: selectedPO.id,
        entries: nonEmptyEntries.map((entry) => ({
          vehicle_number: entry.vehicle_number.trim(),
          tracking_number: entry.tracking_number.trim(),
          box_count: Number(entry.box_count),
        })),
        userId: user?.id,
      })
      clearReceiveDraft()
      await loadAll(true)
      showMessage({ title: 'บันทึกสำเร็จ', message: 'บันทึกข้อมูลขนส่งแล้ว โดยยังไม่ได้รับสินค้าเข้าคลัง' })
    } catch (e: any) {
      showMessage({ title: 'เกิดข้อผิดพลาด', message: 'บันทึกข้อมูลขนส่งไม่สำเร็จ: ' + (e?.message || e) })
    } finally {
      setTrackingSaving(false)
    }
  }

  async function saveReceivingNote() {
    if (!selectedPO || noteSaving || saving || trackingSaving) return
    const poId = selectedPO.id
    const note = grNote.trim()
    setNoteSaving(true)
    try {
      await updatePOReceivingNote(poId, note)
      const updateNote = (po: InventoryPO) => po.id === poId ? { ...po, receiving_note: note } : po
      setSelectedPO((po) => po ? updateNote(po) : po)
      setNewPOs((pos) => pos.map(updateNote))
      setPartialPOs((pos) => pos.map(updateNote))
      if (posCacheRef.current) {
        posCacheRef.current = {
          newPOs: posCacheRef.current.newPOs.map(updateNote),
          partialPOs: posCacheRef.current.partialPOs.map(updateNote),
        }
      }
      showMessage({ title: 'บันทึกสำเร็จ', message: 'บันทึกหมายเหตุแล้ว โดยยังไม่ได้รับสินค้าเข้าคลัง' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String((error as { message?: string })?.message || error)
      showMessage({ title: 'เกิดข้อผิดพลาด', message: 'บันทึกหมายเหตุไม่สำเร็จ: ' + message })
    } finally {
      setNoteSaving(false)
    }
  }

  function addReceiveItemImages(index: number, files: FileList | null) {
    if (!files || files.length === 0) return
    const target = receiveItems[index]
    if (!target) return
    const remain = Math.max(MAX_ITEM_IMAGES - target.images.length, 0)
    if (remain === 0) return

    const drafts = Array.from(files)
      .slice(0, remain)
      .map((file) => ({
        id: crypto.randomUUID(),
        file,
        previewUrl: URL.createObjectURL(file),
      }))
    if (drafts.length === 0) return

    if (pendingImageSelection) {
      revokeImageDraftList(pendingImageSelection.drafts)
    }
    setPendingImageSelection({ itemIndex: index, drafts })
  }

  function confirmPendingImageSelection() {
    if (!pendingImageSelection) return
    const { itemIndex, drafts } = pendingImageSelection
    setReceiveItems((prev) =>
      prev.map((item, i) => {
        if (i !== itemIndex) return item
        const remain = Math.max(MAX_ITEM_IMAGES - item.images.length, 0)
        return { ...item, images: [...item.images, ...drafts.slice(0, remain)] }
      })
    )
    setPendingImageSelection(null)
  }

  function removeReceiveItemImage(index: number, imageId: string) {
    setReceiveItems((prev) =>
      prev.map((item, i) => {
        if (i !== index) return item
        const target = item.images.find((img) => img.id === imageId)
        if (target) URL.revokeObjectURL(target.previewUrl)
        return { ...item, images: item.images.filter((img) => img.id !== imageId) }
      })
    )
  }

  function reorderReceiveItemImage(index: number, imageId: string, direction: -1 | 1) {
    setReceiveItems((prev) =>
      prev.map((item, i) => {
        if (i !== index) return item
        const currentIndex = item.images.findIndex((img) => img.id === imageId)
        if (currentIndex < 0) return item
        const nextIndex = currentIndex + direction
        if (nextIndex < 0 || nextIndex >= item.images.length) return item
        const cloned = [...item.images]
        const [moved] = cloned.splice(currentIndex, 1)
        cloned.splice(nextIndex, 0, moved)
        return { ...item, images: cloned }
      })
    )
  }

  async function uploadReceiveItemImages(
    poId: string,
    item: ReceiveItem,
    itemIndex: number,
    uploadedRefs: Array<{ bucket: string; path: string }>
  ) {
    const uploaded = await Promise.all(
      item.images.map(async (img, imageIndex) => {
        const ext = img.file.name.split('.').pop() || 'jpg'
        const path = `${poId}/${item.product_id}/${Date.now()}-${itemIndex + 1}-${imageIndex + 1}-${crypto.randomUUID()}.${ext}`
        const { error } = await supabase.storage.from(GR_ITEM_IMAGES_BUCKET).upload(path, img.file, { upsert: false })
        if (error) throw error
        uploadedRefs.push({ bucket: GR_ITEM_IMAGES_BUCKET, path })
        return {
          storage_bucket: GR_ITEM_IMAGES_BUCKET,
          storage_path: path,
          file_name: img.file.name,
          mime_type: img.file.type || undefined,
          size_bytes: img.file.size,
          sort_order: imageIndex + 1,
        }
      })
    )
    return uploaded
  }

  const totalReceived = receiveItems.reduce((s, i) => s + (Number(i.qty_received) || 0), 0)
  const totalOrdered = receiveItems.reduce((s, i) => s + i.qty_ordered, 0)
  const totalShortage = receiveItems.reduce((s, i) => s + Math.max(i.qty_ordered - (Number(i.qty_received) || 0), 0), 0)
  const totalExcess = receiveItems.reduce((s, i) => s + Math.max((Number(i.qty_received) || 0) - i.qty_ordered, 0), 0)
  const hasShortage = receiveItems.some((i) => (Number(i.qty_received) || 0) < i.qty_ordered)
  const hasExcess = receiveItems.some((i) => (Number(i.qty_received) || 0) > i.qty_ordered)
  const costPerPiece = totalReceived > 0 && Number(domCost) > 0 ? Number(domCost) / totalReceived : 0

  async function handleReceive() {
    if (!selectedPO) return
    if (receiveItems.some((i) => (Number(i.qty_received) || 0) < 0)) {
      showMessage({ message: 'จำนวนรับไม่สามารถติดลบได้' })
      return
    }
    const totalRcv = receiveItems.reduce((s, i) => s + (Number(i.qty_received) || 0), 0)
    const totalOrd = receiveItems.reduce((s, i) => s + i.qty_ordered, 0)
    const confirmMsg = hasExcess
      ? `ยืนยันรับสินค้าเกิน (${totalRcv}/${totalOrd} ชิ้น, เกิน ${totalExcess} ชิ้น) สำหรับ PO ${selectedPO.po_no} ?`
      : totalRcv < totalOrd
        ? `ยืนยันรับสินค้าบางส่วน (${totalRcv}/${totalOrd} ชิ้น) สำหรับ PO ${selectedPO.po_no} ?`
        : `ยืนยันรับสินค้าครบ (${totalRcv} ชิ้น) สำหรับ PO ${selectedPO.po_no} ?`
    const ok = await showConfirm({ title: 'รับสินค้า', message: confirmMsg, confirmText: 'ยืนยันรับ' })
    if (!ok) return
    setSaving(true)
    const uploadedRefs: Array<{ bucket: string; path: string }> = []
    try {
      const itemPayload = await Promise.all(
        receiveItems.map(async (i, idx) => ({
          product_id: i.product_id,
          qty_received: Number(i.qty_received) || 0,
          qty_ordered: i.qty_ordered,
          shortage_note: i.shortage_note || undefined,
          images: await uploadReceiveItemImages(selectedPO.id, i, idx, uploadedRefs),
        }))
      )

      await receiveGR({
        poId: selectedPO.id,
        items: itemPayload,
        shipping: {
          dom_shipping_company: domCompany || undefined,
          dom_shipping_cost: domCost ? Number(domCost) : undefined,
          note: grNote || undefined,
          shortage_note: shortageNote || undefined,
        },
        userId: user?.id,
      })
      clearReceiveDraft()
      await loadAll(true)
    } catch (e: any) {
      if (uploadedRefs.length > 0) {
        await Promise.all(
          uploadedRefs.map(async (ref) => {
            try {
              await supabase.storage.from(ref.bucket).remove([ref.path])
            } catch {
              // Ignore cleanup failures; DB transaction is still safe.
            }
          })
        )
      }
      showMessage({ title: 'เกิดข้อผิดพลาด', message: 'รับเข้าคลังไม่สำเร็จ: ' + (e?.message || e) })
    } finally {
      setSaving(false)
    }
  }

  async function openDetail(gr: InventoryGR) {
    setViewing(gr)
    setDetailLoading(true)
    try {
      const detail = await loadGRDetail(gr.id, canSeeFinancial)
      setViewing(detail)
    } catch (e) {
      console.error(e)
    } finally {
      setDetailLoading(false)
    }
  }

  async function openFreightEditor(poId: string, gr?: InventoryGR) {
    setFreightLoading(true)
    try {
      const po = await loadPODetail(poId, canSeeFinancial)
      setFreightEditor({ po, gr })
    } catch {
      showMessage({ title: 'เกิดข้อผิดพลาด', message: 'โหลดค่าขนส่งของใบสั่งซื้อไม่สำเร็จ' })
    } finally {
      setFreightLoading(false)
    }
  }

  async function refreshAfterFreight() {
    if (!freightEditor) return
    const { po, gr } = freightEditor
    setFreightEditor(null)
    if (gr) {
      await openDetail(gr)
    } else {
      try {
        const refreshed = await loadPODetail(po.id, canSeeFinancial)
        setSelectedPO(current => current?.id === po.id ? {
          ...current,
          intl_shipping_cost_thb: refreshed.intl_shipping_cost_thb,
          inbound_freight_thb: refreshed.inbound_freight_thb,
        } : current)
      } catch {
        showMessage({ title: 'บันทึกค่าขนส่งแล้ว', message: 'โหลดข้อมูลล่าสุดไม่สำเร็จ กรุณาเปิดใบตรวจรับอีกครั้ง' })
      }
    }
    await loadAll(true)
  }

  async function handleCancelGR(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!viewing || cancelSaving) return
    if (!cancelReason.trim()) {
      setCancelError('กรุณาระบุเหตุผลการยกเลิก')
      return
    }

    setCancelSaving(true)
    setCancelError('')
    try {
      await cancelGoodsReceipt(viewing.id, cancelPO, cancelReason.trim())
      setCancelOpen(false)
      setViewing(null)
      await loadAll(true)
      showMessage({ title: cancelPO ? 'ยกเลิก GR และ PO แล้ว' : 'ยกเลิก GR แล้ว', message: 'ย้อนยอดสต็อกจากใบรับเรียบร้อย' })
    } catch (error) {
      const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : 'ยกเลิกใบรับไม่สำเร็จ'
      setCancelError(message)
    } finally {
      setCancelSaving(false)
    }
  }

  const statusTabs = [
    { key: 'all', label: 'ทั้งหมด' },
    { key: 'partial', label: 'รับบางส่วน' },
    { key: 'received', label: 'รับครบ' },
    { key: 'cancelled', label: 'ยกเลิก' },
  ]

  const sortedNewPOs = useMemo(
    () => [...newPOs].sort((a, b) => getEtaMeta(a.expected_arrival_date).sortValue - getEtaMeta(b.expected_arrival_date).sortValue),
    [newPOs]
  )
  const sortedPartialPOs = useMemo(
    () => [...partialPOs].sort((a, b) => getEtaMeta(a.expected_arrival_date).sortValue - getEtaMeta(b.expected_arrival_date).sortValue),
    [partialPOs]
  )
  const partialCount = partialPOs.length
  const receiveQueueCount = sortedNewPOs.length + sortedPartialPOs.length
  const grRowsWithGroup = useMemo(() => {
    let lastPoNo = ''
    let groupIndex = -1
    return grs.map((gr) => {
      const poNo = gr.inv_po?.po_no || '-'
      if (poNo !== lastPoNo) {
        groupIndex += 1
        lastPoNo = poNo
      }
      return { gr, groupIndex }
    })
  }, [grs])

  const detailCostMeta = useMemo(() => {
    const poItems = (((viewing as any)?.inv_po?.inv_po_items) || []) as Array<{
      product_id?: string | null
      qty?: number | null
      qty_received_total?: number | null
      unit_price?: number | null
    }>
    const unitPriceByProductId: Record<string, number> = {}
    poItems.forEach((poItem) => {
      if (!poItem?.product_id) return
      if (poItem.unit_price == null) return
      unitPriceByProductId[poItem.product_id] = Number(poItem.unit_price)
    })

    const poTotalOrdered = poItems.reduce((sum, poItem) => sum + (Number(poItem.qty) || 0), 0)
    const originShipping = viewing?.inv_po?.intl_shipping_cost_thb
    const inboundShipping = viewing?.inv_po?.inbound_freight_thb
    const intlShippingPerPiece =
      (originShipping != null || inboundShipping != null) && poTotalOrdered > 0
        ? (Number(originShipping ?? 0) + Number(inboundShipping ?? 0)) / poTotalOrdered
        : null

    const grItems = (viewing?.inv_gr_items || []) as Array<{ qty_received?: number | null }>
    const grTotalReceived = grItems.reduce((sum, grItem) => sum + (Number(grItem.qty_received) || 0), 0)
    const domShippingPerPiece =
      viewing?.dom_cost_per_piece != null
        ? Number(viewing.dom_cost_per_piece)
        : viewing?.dom_shipping_cost != null && grTotalReceived > 0
          ? Number(viewing.dom_shipping_cost) / grTotalReceived
          : null

    return {
      unitPriceByProductId,
      poTotalOrdered,
      grTotalReceived,
      intlShippingPerPiece,
      domShippingPerPiece,
    }
  }, [viewing])

  useEffect(() => {
    if (mobileSection === 'receive' && receiveQueueCount === 0) {
      setMobileSection('list')
    }
  }, [mobileSection, receiveQueueCount])

  return (
    <div
      className={
        embedDark
          ? 'p-3 space-y-3 mt-0 w-full max-w-lg mx-auto md:max-w-none md:mx-0'
          : 'space-y-4 mt-2'
      }
    >
      <div
        className={`md:hidden rounded-xl border p-2 ${
          embedDark
            ? 'border-slate-700 bg-slate-800 shadow-md shadow-black/15'
            : 'border-gray-200 bg-white shadow-sm'
        }`}
      >
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => setMobileSection('receive')}
            className={`px-3 py-2 rounded-lg text-sm font-semibold transition-colors ${
              mobileSection === 'receive'
                ? 'bg-emerald-600 text-white shadow-md shadow-emerald-900/40'
                : embedDark
                  ? 'bg-slate-700/80 text-gray-300'
                  : 'bg-gray-100 text-gray-600'
            }`}
          >
            รับเข้า
            {receiveQueueCount > 0 && (
              <span className={`ml-1.5 inline-flex items-center justify-center min-w-[1.1rem] h-5 px-1.5 rounded-full text-[11px] font-bold ${
                mobileSection === 'receive' ? 'bg-white text-emerald-700' : 'bg-red-500 text-white'
              }`}>
                {receiveQueueCount}
              </span>
            )}
          </button>
          <button
            onClick={() => setMobileSection('list')}
            className={`px-3 py-2 rounded-lg text-sm font-semibold transition-colors ${
              mobileSection === 'list'
                ? 'bg-emerald-600 text-white shadow-md shadow-emerald-900/40'
                : embedDark
                  ? 'bg-slate-700/80 text-gray-300'
                  : 'bg-gray-100 text-gray-600'
            }`}
          >
            รายการ
          </button>
        </div>
      </div>

      {/* ── New POs waiting for first GR ── */}
      {sortedNewPOs.length > 0 && (
        <div
          className={`${mobileSection === 'receive' ? 'block' : 'hidden'} md:block rounded-xl border ${
            embedDark ? 'p-3 border-sky-800/50 bg-sky-950/20' : 'p-3 md:p-4 border-blue-200 bg-blue-50'
          }`}
        >
          <h3 className={`text-sm font-semibold mb-3 ${embedDark ? 'text-sky-200' : 'text-blue-800'}`}>
            PO ใหม่ รอรับเข้าคลัง ({sortedNewPOs.length})
          </h3>

          <div className="md:hidden space-y-2">
            {sortedNewPOs.map((po) => {
              const eta = getEtaMeta(po.expected_arrival_date)
              const isThailand = getPOSellerType(po) === 'thailand'
              return (
                <div
                  key={po.id}
                  className={`rounded-xl border p-3 text-sm ${
                    embedDark
                      ? isThailand ? 'border-sky-700/50 bg-sky-950/30' : 'border-orange-700/50 bg-orange-950/25'
                      : isThailand ? 'border-sky-300 bg-sky-50' : 'border-orange-300 bg-orange-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`font-semibold ${embedDark ? 'text-white' : 'text-gray-900'}`}>{po.po_no}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          isThailand ? 'bg-sky-200 text-sky-800' : 'bg-orange-200 text-orange-800'
                        }`}>
                          {isThailand ? 'ไทย' : 'ตปท.'}
                        </span>
                      </div>
                      {getPOShipmentEntries(po).length > 0 && (
                        <div className={`mt-1 w-fit rounded-md px-2 py-0.5 text-xs font-semibold ${embedDark ? 'bg-violet-950/70 text-violet-300' : 'bg-violet-100 text-violet-700'}`}>
                          <ShipmentEntriesDisplay po={po} compact twoColumns />
                        </div>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <span className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                          {formatDateThai(po.expected_arrival_date)}
                        </span>
                        <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-semibold ${eta.color}`}>
                          {eta.label}
                        </span>
                      </div>
                    </div>
                    <button
                      onClick={() => openEtaEdit(po)}
                      aria-label="แก้ไขกำหนดเข้า"
                      title="แก้ไขกำหนดเข้า"
                      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border ${
                        embedDark
                          ? 'border-sky-600/50 bg-slate-800 text-sky-300'
                          : 'border-blue-300 bg-blue-50 text-blue-700'
                      }`}
                    >
                      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 3.487a2.25 2.25 0 1 1 3.182 3.182L8.71 18.003 4.5 19.125l1.122-4.21L16.862 3.487Z" />
                        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 4.5l3.182 3.182" />
                      </svg>
                    </button>
                  </div>
                  <button
                    onClick={() => openReceive(po, false)}
                    className="mt-2 w-full px-3 py-2 bg-emerald-600 text-white rounded-lg text-sm font-semibold hover:bg-emerald-500"
                  >
                    รับเข้าคลัง
                  </button>
                </div>
              )
            })}
          </div>

          <div className="hidden md:flex md:flex-wrap md:items-start gap-2">
            {sortedNewPOs.map((po) => {
              const eta = getEtaMeta(po.expected_arrival_date)
              const isThailand = getPOSellerType(po) === 'thailand'
              return (
                <div
                  key={po.id}
                  className={`relative w-[280px] shrink-0 max-w-full min-h-[104px] px-3 pt-2 pb-10 border rounded-lg text-sm ${
                    embedDark
                      ? isThailand ? 'border-sky-700/50 bg-sky-950/30 text-sky-200' : 'border-orange-700/50 bg-orange-950/25 text-orange-200'
                      : isThailand ? 'border-sky-300 bg-sky-50 text-sky-800' : 'border-orange-300 bg-orange-50 text-orange-800'
                  }`}
                >
                  <div className="h-full">
                    <button
                      onClick={() => openReceive(po, false)}
                      className={`block w-full min-w-0 text-left font-medium transition-colors ${
                        embedDark ? 'hover:text-sky-100' : 'hover:text-blue-800'
                      }`}
                    >
                      <div className="flex flex-wrap items-center gap-2 pr-12">
                        <span className="text-sm whitespace-nowrap">{po.po_no}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          isThailand ? 'bg-sky-200 text-sky-800' : 'bg-orange-200 text-orange-800'
                        }`}>
                          {isThailand ? 'ไทย' : 'ตปท.'}
                        </span>
                      </div>
                      <div className={`text-sm mt-1 font-medium ${embedDark ? 'text-gray-400' : 'text-gray-600'}`}>
                        กำหนดเข้า: {formatDateThai(po.expected_arrival_date)}
                      </div>
                      {getPOShipmentEntries(po).length > 0 && (
                        <div className={`text-sm mt-1 w-full min-w-0 rounded-md px-2 py-0.5 font-semibold ${embedDark ? 'bg-violet-950/70 text-violet-300' : 'bg-violet-100 text-violet-700'}`}>
                          <ShipmentEntriesDisplay po={po} compact twoColumns />
                        </div>
                      )}
                    </button>
                    <button
                      onClick={() => openEtaEdit(po)}
                      aria-label="แก้ไขกำหนดเข้า"
                      title="แก้ไขกำหนดเข้า"
                      className={`absolute right-3 top-2 inline-flex h-9 w-9 items-center justify-center rounded-md border transition-colors ${
                        embedDark
                          ? 'border-sky-600/50 bg-slate-800 text-sky-300 hover:bg-slate-700'
                          : 'border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100'
                      }`}
                    >
                      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 3.487a2.25 2.25 0 1 1 3.182 3.182L8.71 18.003 4.5 19.125l1.122-4.21L16.862 3.487Z" />
                        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 4.5l3.182 3.182" />
                      </svg>
                    </button>
                  </div>
                  <span className={`absolute bottom-2 right-3 inline-block px-2 py-0.5 rounded-full text-sm font-semibold ${eta.color}`}>
                    {eta.label}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Partial POs waiting for follow-up GR ── */}
      {sortedPartialPOs.length > 0 && (
        <div
          className={`${mobileSection === 'receive' ? 'block' : 'hidden'} md:block rounded-xl border ${
            embedDark ? 'p-3 border-amber-800/45 bg-amber-950/15' : 'p-3 md:p-4 border-amber-200 bg-amber-50'
          }`}
        >
          <h3 className={`text-sm font-semibold mb-3 flex items-center gap-2 ${embedDark ? 'text-amber-200' : 'text-amber-800'}`}>
            PO รอรับเพิ่ม
            <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-600 text-white text-xs font-bold">
              {partialCount}
            </span>
          </h3>

          <div className="md:hidden space-y-2">
            {sortedPartialPOs.map((po) => {
              const items = (po.inv_po_items || []) as any[]
              const totalQty = items.reduce((s: number, i: any) => s + (Number(i.qty) || 0), 0)
              const totalRecv = items.reduce((s: number, i: any) => s + (Number(i.qty_received_total) || 0), 0)
              const outstanding = Math.max(0, totalQty - totalRecv - items.reduce((sum: number, item: { resolution_qty?: number | null }) => sum + Number(item.resolution_qty || 0), 0))
              const isThailand = getPOSellerType(po) === 'thailand'
              return (
                <div
                  key={po.id}
                  className={`border rounded-xl p-3 space-y-2.5 ${
                    embedDark
                      ? isThailand ? 'border-sky-700/50 bg-sky-950/30' : 'border-orange-700/50 bg-orange-950/25'
                      : isThailand ? 'border-sky-300 bg-sky-50' : 'border-orange-300 bg-orange-50'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`font-semibold ${embedDark ? 'text-white' : 'text-gray-900'}`}>{po.po_no}</span>
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          isThailand ? 'bg-sky-200 text-sky-800' : 'bg-orange-200 text-orange-800'
                        }`}>
                          {isThailand ? 'ไทย' : 'ตปท.'}
                        </span>
                      </div>
                      {getPOShipmentEntries(po).length > 0 && (
                        <div className={`text-xs mt-1 w-fit rounded-md px-2 py-0.5 font-semibold ${embedDark ? 'bg-violet-950/70 text-violet-300' : 'bg-violet-100 text-violet-700'}`}>
                          <ShipmentEntriesDisplay po={po} compact twoColumns />
                        </div>
                      )}
                      <div className={`text-xs mt-1 ${embedDark ? 'text-gray-400' : 'text-gray-500'}`}>
                        รับแล้ว {totalRecv.toLocaleString()}/{totalQty.toLocaleString()}
                      </div>
                    </div>
                    <span className="inline-block px-2 py-0.5 bg-amber-100 text-amber-800 rounded-full text-xs font-semibold whitespace-nowrap">
                      ค้างรับ {outstanding.toLocaleString()} ชิ้น
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <span className="inline-block px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                      {formatDateThai(po.expected_arrival_date)}
                    </span>
                  </div>
                  <button
                    onClick={() => openReceive(po, true)}
                    className="w-full px-3 py-2 bg-amber-600 text-white rounded-lg text-sm font-semibold hover:bg-amber-500"
                  >
                    รับเพิ่ม
                  </button>
                </div>
              )
            })}
          </div>

          <div className="hidden md:flex md:flex-wrap md:items-start gap-2">
            {sortedPartialPOs.map((po) => {
              const items = (po.inv_po_items || []) as any[]
              const totalQty = items.reduce((s: number, i: any) => s + (Number(i.qty) || 0), 0)
              const totalRecv = items.reduce((s: number, i: any) => s + (Number(i.qty_received_total) || 0), 0)
              const outstanding = Math.max(0, totalQty - totalRecv - items.reduce((sum: number, item: { resolution_qty?: number | null }) => sum + Number(item.resolution_qty || 0), 0))
              const isThailand = getPOSellerType(po) === 'thailand'
              return (
                <div
                  key={po.id}
                  className={`w-[280px] shrink-0 max-w-full min-h-[104px] space-y-2 border rounded-lg px-3 pt-2 pb-2 text-sm ${
                    embedDark
                      ? isThailand ? 'border-sky-700/50 bg-sky-950/30' : 'border-orange-700/50 bg-orange-950/25'
                      : isThailand ? 'border-sky-300 bg-sky-50' : 'border-orange-300 bg-orange-50'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`font-medium text-sm ${embedDark ? 'text-white' : isThailand ? 'text-sky-800' : 'text-orange-800'}`}>{po.po_no}</span>
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                      isThailand ? 'bg-sky-200 text-sky-800' : 'bg-orange-200 text-orange-800'
                    }`}>
                      {isThailand ? 'ไทย' : 'ตปท.'}
                    </span>
                  </div>
                  <div className={`font-medium ${embedDark ? 'text-gray-400' : 'text-gray-600'}`}>
                    กำหนดเข้า: {formatDateThai(po.expected_arrival_date)}
                  </div>
                  {getPOShipmentEntries(po).length > 0 && (
                    <div className={`w-full min-w-0 rounded-md px-2 py-0.5 text-xs font-semibold [overflow-wrap:anywhere] ${embedDark ? 'bg-violet-950/70 text-violet-300' : 'bg-violet-100 text-violet-700'}`}>
                      <ShipmentEntriesDisplay po={po} compact twoColumns />
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`text-xs ${embedDark ? 'text-gray-400' : 'text-gray-500'}`}>
                      รับแล้ว {totalRecv.toLocaleString()}/{totalQty.toLocaleString()}
                    </span>
                    <span className="inline-block px-2 py-0.5 bg-amber-100 text-amber-800 rounded-full text-xs font-semibold">
                      ค้างรับ {outstanding.toLocaleString()} ชิ้น
                    </span>
                  </div>
                  <div className="flex items-center justify-end gap-3 pt-1">
                    <button
                      onClick={() => openReceive(po, true)}
                      className="shrink-0 px-3 py-1.5 bg-amber-600 text-white rounded-lg text-xs font-semibold hover:bg-amber-700 transition-colors"
                    >
                      รับเพิ่ม
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Filter Bar ── */}
      <div
        className={`${mobileSection === 'list' ? 'block' : 'hidden'} md:block rounded-xl border ${
          embedDark
            ? 'p-3 border-slate-700 bg-slate-800 shadow-md shadow-black/15'
            : 'p-4 border-gray-200 bg-white shadow-sm'
        }`}
      >
        <div className="md:hidden space-y-2.5">
          <div className={`flex gap-1 rounded-lg p-1 overflow-x-auto ${embedDark ? 'bg-slate-700/80' : 'bg-gray-100'}`}>
            {statusTabs.map((t) => (
              <button
                key={t.key}
                onClick={() => setStatusFilter(t.key)}
                className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors whitespace-nowrap ${
                  statusFilter === t.key
                    ? embedDark
                      ? 'bg-slate-900 shadow-md ring-1 ring-emerald-500/50 text-emerald-400'
                      : 'bg-white shadow text-emerald-700'
                    : embedDark
                      ? 'text-gray-400 hover:text-gray-200'
                      : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className={`flex gap-1 rounded-lg p-1 overflow-x-auto ${embedDark ? 'bg-slate-700/80' : 'bg-gray-100'}`}>
            {[
              { key: 'all', label: 'ทุกประเภท' },
              { key: 'normal', label: 'ปกติ', color: 'text-blue-700' },
              { key: 'urgent', label: 'ด่วน', color: 'text-red-700' },
              { key: 'machinery', label: 'ช่าง', color: 'text-violet-700' },
            ].map((t) => (
              <button
                key={t.key}
                onClick={() => setTypeFilter(t.key)}
                className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors whitespace-nowrap ${
                  typeFilter === t.key
                    ? embedDark
                      ? `bg-slate-900 shadow-md ring-1 ring-slate-500/50 ${t.color === 'text-blue-700' ? 'text-sky-400' : t.color === 'text-red-700' ? 'text-red-400' : 'text-gray-200'}`
                      : `bg-white shadow ${t.color || 'text-gray-800'}`
                    : embedDark
                      ? 'text-gray-400 hover:text-gray-200'
                      : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div>
            <input
              type="text"
              placeholder="ค้นหาเลขที่ GR..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className={`w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 ${
                embedDark
                  ? 'border-slate-600 bg-slate-900/80 text-white placeholder:text-gray-500'
                  : ''
              }`}
            />
          </div>
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className={`px-2 py-2 border rounded-lg text-sm focus:outline-none ${
                embedDark ? 'border-slate-600 bg-slate-900/80 text-white' : 'text-black'
              }`}
              title="วันที่สร้างใบรับสินค้า ตั้งแต่"
            />
            <span className={`text-sm ${embedDark ? 'text-gray-500' : 'text-gray-400'}`}>-</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className={`px-2 py-2 border rounded-lg text-sm focus:outline-none ${
                embedDark ? 'border-slate-600 bg-slate-900/80 text-white' : 'text-black'
              }`}
              title="วันที่สร้างใบรับสินค้า ถึง"
            />
          </div>
        </div>

        <div className="hidden md:flex md:flex-wrap md:items-center gap-3">
          <div className={`flex gap-1 rounded-lg p-1 ${embedDark ? 'bg-slate-700/80' : 'bg-gray-100'}`}>
            {statusTabs.map((t) => (
              <button
                key={t.key}
                onClick={() => setStatusFilter(t.key)}
                className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors ${
                  statusFilter === t.key
                    ? embedDark
                      ? 'bg-slate-900 shadow-md ring-1 ring-emerald-500/50 text-emerald-400'
                      : 'bg-white shadow text-emerald-700'
                    : embedDark
                      ? 'text-gray-400 hover:text-gray-200'
                      : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className={`flex gap-1 rounded-lg p-1 ${embedDark ? 'bg-slate-700/80' : 'bg-gray-100'}`}>
            {[
              { key: 'all', label: 'ทุกประเภท' },
              { key: 'normal', label: 'ปกติ', color: 'text-blue-700' },
              { key: 'urgent', label: 'ด่วน', color: 'text-red-700' },
              { key: 'machinery', label: 'ช่าง', color: 'text-violet-700' },
            ].map((t) => (
              <button
                key={t.key}
                onClick={() => setTypeFilter(t.key)}
                className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors ${
                  typeFilter === t.key
                    ? embedDark
                      ? `bg-slate-900 shadow-md ring-1 ring-slate-500/50 ${t.color === 'text-blue-700' ? 'text-sky-400' : t.color === 'text-red-700' ? 'text-red-400' : 'text-gray-200'}`
                      : `bg-white shadow ${t.color || 'text-gray-800'}`
                    : embedDark
                      ? 'text-gray-400 hover:text-gray-200'
                      : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="w-full md:flex-1 md:min-w-[200px]">
            <input
              type="text"
              placeholder="ค้นหาเลขที่ GR..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className={`w-full px-3 py-2 border rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 ${
                embedDark
                  ? 'border-slate-600 bg-slate-900/80 text-white placeholder:text-gray-500'
                  : ''
              }`}
            />
          </div>
          <div className="w-full md:w-auto flex items-center gap-2">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className={`flex-1 md:flex-none px-2 py-2 border rounded-lg text-sm focus:outline-none ${
                embedDark ? 'border-slate-600 bg-slate-900/80 text-white' : 'text-black'
              }`}
              title="วันที่สร้างใบรับสินค้า ตั้งแต่"
            />
            <span className={`text-sm ${embedDark ? 'text-gray-500' : 'text-gray-400'}`}>-</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className={`flex-1 md:flex-none px-2 py-2 border rounded-lg text-sm focus:outline-none ${
                embedDark ? 'border-slate-600 bg-slate-900/80 text-white' : 'text-black'
              }`}
              title="วันที่สร้างใบรับสินค้า ถึง"
            />
          </div>
        </div>
      </div>

      {/* ── GR List ── */}
      <div
        className={`${mobileSection === 'list' ? 'block' : 'hidden'} md:block rounded-xl border ${
          embedDark
            ? 'border-slate-700 bg-slate-800 shadow-md shadow-black/15'
            : 'border-gray-200 bg-white shadow-sm'
        }`}
      >
        {loading ? (
          <div className="flex justify-center items-center py-16">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-emerald-500" />
          </div>
        ) : grs.length === 0 ? (
          <div className={`text-center py-16 ${embedDark ? 'text-gray-500' : 'text-gray-400'}`}>ไม่พบรายการ GR</div>
        ) : (
          <>
          <div className={`md:hidden divide-y ${embedDark ? 'divide-slate-700' : ''}`}>
            {grRowsWithGroup.map(({ gr, groupIndex }) => {
              const items = (gr as any).inv_gr_items || []
              const grTotalOrdered = items.reduce((s: number, i: any) => s + (Number(i.qty_ordered) || 0), 0)
              const grTotalReceived = items.reduce((s: number, i: any) => s + (Number(i.qty_received) || 0), 0)
              const st = getGRDisplayStatus(gr)
              const eta = getEtaMeta(gr.inv_po?.expected_arrival_date)
              const poStatus = (gr.inv_po as any)?.status
              const showEtaCountdown = !['partial', 'received', 'cancelled'].includes(gr.status) && !['partial', 'received', 'closed'].includes(poStatus || '')
              const rowBg = embedDark
                ? groupIndex % 2 === 0
                  ? 'bg-slate-800/90'
                  : 'bg-slate-900/50'
                : groupIndex % 2 === 0
                  ? 'bg-blue-200'
                  : 'bg-white'
              return (
                <div key={gr.id} className={`p-3 space-y-2 ${rowBg}`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className={`font-semibold ${embedDark ? 'text-white' : 'text-gray-900'}`}>{gr.gr_no}</div>
                    <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold ${st.color}`}>{st.label}</span>
                  </div>
                  <div className={`space-y-1 text-xs ${embedDark ? 'text-gray-300' : 'text-gray-700'}`}>
                    <div>
                      PO: <span className="font-medium">{gr.inv_po?.po_no || '-'}</span>
                    </div>
                    <div>
                      ข้อมูลขนส่ง: <ShipmentEntriesDisplay po={gr.inv_po} compact />
                    </div>
                    <div>วันที่รับ: {gr.received_at ? new Date(gr.received_at).toLocaleDateString('th-TH', { day: '2-digit', month: 'short', year: 'numeric' }) : '-'}</div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full border ${
                          embedDark
                            ? 'bg-slate-800/90 text-gray-200 border-slate-600'
                            : 'bg-white/80 text-gray-700 border-gray-200'
                        }`}
                      >
                        กำหนดเข้า: {formatDateThai(gr.inv_po?.expected_arrival_date)}
                      </span>
                      {showEtaCountdown && (
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full font-semibold ${eta.color}`}>
                          {eta.label}
                        </span>
                      )}
                    </div>
                    <div>
                      จำนวน:{' '}
                      <span
                        className={
                          grTotalReceived < grTotalOrdered
                            ? embedDark
                              ? 'text-red-400 font-semibold'
                              : 'text-red-600 font-semibold'
                            : 'font-semibold'
                        }
                      >
                        {grTotalReceived}/{grTotalOrdered}
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={() => openDetail(gr)}
                    title="ดูรายละเอียด"
                    aria-label={`ดูรายละเอียด ${gr.gr_no}`}
                    className={`inline-flex h-10 w-10 items-center justify-center rounded-lg text-sm font-semibold ${
                      embedDark
                        ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-700/50 hover:bg-emerald-900/60'
                        : 'bg-emerald-50 text-emerald-700'
                    }`}
                  >
                    <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  </button>
                </div>
              )
            })}
          </div>
          <div className="hidden md:block overflow-x-auto">
            <table className={`w-full min-w-[1480px] table-fixed text-xs leading-relaxed [&_td]:px-3 [&_th]:px-3 [&_td]:[overflow-wrap:anywhere]`}>
              <colgroup>
                <col className="w-[140px]" />
                <col className="w-[140px]" />
                <col />
                <col className="w-[116px]" />
                <col className="w-[128px]" />
                <col className="w-[116px]" />
                <col className="w-[106px]" />
                <col className="w-[100px]" />
                {canSeeShipping && <><col className="w-[176px]" /><col className="w-[124px]" /></>}
                <col className="w-[64px]" />
              </colgroup>
              <thead>
                <tr className="bg-gray-50 border-b">
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">เลขที่ GR</th>
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">PO</th>
                   <th className="px-4 py-3 text-left font-semibold text-gray-600">ข้อมูลขนส่ง</th>
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">กำหนดเข้า</th>
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">สถานะ</th>
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">วันที่รับ</th>
                  <th className="px-4 py-3 text-left font-semibold text-gray-600">ผู้สร้าง</th>
                  <th className="px-4 py-3 text-center font-semibold text-gray-600">จำนวน</th>
                  {canSeeShipping && (
                    <>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">ค่าขนส่ง(ตปท)/ชิ้น</th>
                      <th className="px-4 py-3 text-right font-semibold text-gray-600">ค่าขนส่ง(ไทย)/ชิ้น</th>
                    </>
                  )}
                  <th className="px-4 py-3 text-right font-semibold text-gray-600">จัดการ</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {grRowsWithGroup.map(({ gr, groupIndex }) => {
                  const items = (gr as any).inv_gr_items || []
                  const grTotalOrdered = items.reduce((s: number, i: any) => s + (Number(i.qty_ordered) || 0), 0)
                  const grTotalReceived = items.reduce((s: number, i: any) => s + (Number(i.qty_received) || 0), 0)
                  const st = getGRDisplayStatus(gr)
                  const eta = getEtaMeta(gr.inv_po?.expected_arrival_date)
                  const poStatus = (gr.inv_po as any)?.status
                  const showEtaCountdown = !['partial', 'received', 'cancelled'].includes(gr.status) && !['partial', 'received', 'closed'].includes(poStatus || '')
                  const rowBg = groupIndex % 2 === 0 ? 'bg-blue-200' : 'bg-white'
                  const poTotalOrdered = (gr.inv_po?.inv_po_items ?? []).reduce((sum, item) => sum + Number(item.qty ?? 0), 0)
                  const origin = gr.inv_po?.intl_shipping_cost_thb
                  const inbound = gr.inv_po?.inbound_freight_thb
                  const intlShippingTotal = origin != null || inbound != null ? Number(origin ?? 0) + Number(inbound ?? 0) : null
                  const intlShippingPerPiece = intlShippingTotal != null && poTotalOrdered > 0
                    ? intlShippingTotal / poTotalOrdered
                    : null
                  const thaiShippingTotal = gr.dom_shipping_cost != null ? Number(gr.dom_shipping_cost) : null
                  const thaiShippingPerPiece = gr.dom_cost_per_piece != null ? Number(gr.dom_cost_per_piece) : null
                  return (
                    <tr key={gr.id} className={rowBg}>
                      <td className="break-words px-4 py-3 align-top font-medium text-gray-900">{gr.gr_no}</td>
                      <td className="break-words px-4 py-3 align-top text-gray-600">{gr.inv_po?.po_no || '-'}</td>
                      <td className="min-w-0 px-4 py-3 align-top"><ShipmentEntriesDisplay po={gr.inv_po} /></td>
                      <td className="px-4 py-3 align-top text-gray-600">
                        <div className="flex flex-col gap-1">
                          <span>{formatDateThai(gr.inv_po?.expected_arrival_date)}</span>
                          {showEtaCountdown && (
                            <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-semibold w-fit ${eta.color}`}>
                              {eta.label}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 align-top">
                        <span className={`inline-block max-w-full break-words px-2 py-0.5 rounded-full text-xs font-semibold ${st.color}`}>
                          {st.label}
                        </span>
                      </td>
                      <td className="px-4 py-3 align-top text-gray-600">
                        {gr.received_at ? new Date(gr.received_at).toLocaleDateString('th-TH', { day: '2-digit', month: 'short', year: 'numeric' }) : '-'}
                      </td>
                      <td className="break-words px-4 py-3 align-top text-gray-600">{gr.received_by ? userMap[gr.received_by] || '-' : '-'}</td>
                      <td className="px-4 py-3 align-top text-center text-gray-600">
                        <span className={grTotalReceived < grTotalOrdered ? 'text-red-600 font-semibold' : ''}>
                          {grTotalReceived}/{grTotalOrdered}
                        </span>
                      </td>
                      {canSeeShipping && (
                        <>
                          <td className="break-words px-4 py-3 align-top text-right text-gray-600">
                            {formatTotalPerPiece(intlShippingTotal, intlShippingPerPiece)}
                          </td>
                          <td className="break-words px-4 py-3 align-top text-right text-gray-600">
                            {formatTotalPerPiece(thaiShippingTotal, thaiShippingPerPiece)}
                          </td>
                        </>
                      )}
                      <td className="px-4 py-3 align-top text-right">
                        <button
                          onClick={() => openDetail(gr)}
                          title="ดูรายละเอียด"
                          aria-label={`ดูรายละเอียด ${gr.gr_no}`}
                          className="inline-flex h-9 w-9 items-center justify-center bg-emerald-50 text-emerald-700 rounded-lg hover:bg-emerald-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-emerald-600"
                        >
                          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
                            <path strokeLinecap="round" strokeLinejoin="round" d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
      </div>

      {casePO && <ReceivingCaseForm po={casePO} onClose={() => setCasePO(null)} onSaved={() => { clearReceiveDraft(); posCacheRef.current = null; void loadAll(); showMessage({ title: 'บันทึกแล้ว', message: 'ติดตามคำขอได้ที่เมนู ติดตามยอดค้างรับ' }) }} />}
      {/* ── Receive GR Modal ── */}
      <Modal open={receiveOpen} onClose={() => { if (!noteSaving) clearReceiveDraft() }} closeOnBackdropClick={false} contentClassName="max-w-[1400px]">
        <div className="p-4 md:p-6 space-y-5 text-gray-900">
          <h2 className="text-lg md:text-xl font-bold text-gray-900">
            {isFollowUp ? 'รับสินค้าเพิ่ม (Follow-up GR)' : 'ตรวจรับสินค้า (GR)'}
          </h2>
          {selectedPO && (
            <>
              <div className={`rounded-lg p-3 text-sm ${isFollowUp ? 'bg-red-50' : 'bg-orange-50'}`}>
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className={`font-semibold ${isFollowUp ? 'text-red-800' : 'text-orange-800'}`}>PO: {selectedPO.po_no}</span>
                    {selectedPO.supplier_name && <span className="text-gray-600">ผู้ขาย: {selectedPO.supplier_name}</span>}
                    <span className="text-gray-600">กำหนดเข้า: {formatDateThai(selectedPO.expected_arrival_date)}</span>
                    {isFollowUp && <span className="text-red-600 font-medium">รับรอบถัดไป (แสดงเฉพาะยอดค้างรับ)</span>}
                    {hasAccess('purchase-gr') && <button type="button" disabled={saving || noteSaving || trackingSaving} onClick={() => setCasePO(selectedPO)} className="ml-auto rounded-lg border border-amber-400 bg-white px-3 py-2 font-semibold text-amber-800 disabled:opacity-50">ปิดยอดค้างรับ</button>}
                  </div>
                  <div className="rounded-lg border border-orange-200 bg-white/70 p-3">
                    <div className="mb-2 flex items-center justify-between gap-3">
                      <div>
                        <div className="font-semibold text-gray-800">ข้อมูลขนส่ง</div>
                        <div className="text-xs text-gray-500">เพิ่มเลขรถ เลขพัสดุ และจำนวนลังได้หลายรายการ</div>
                      </div>
                      <button
                        type="button"
                        onClick={addShipmentEntry}
                        className="shrink-0 rounded-lg border border-orange-300 bg-orange-50 px-3 py-2 text-xs font-semibold text-orange-700 hover:bg-orange-100"
                      >
                        + เพิ่มรายการ
                      </button>
                    </div>
                    <div className="space-y-2 rounded-lg border border-gray-200 bg-white p-2">
                      {shipmentEntries.map((entry, index) => (
                        <div key={entry.id} className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_120px_40px]">
                          <label className="block min-w-0 text-xs font-medium text-gray-600">
                            <span className={index === 0 ? 'mb-1 block' : 'sr-only'}>เลขรถ</span>
                            <input
                              type="text"
                              value={entry.vehicle_number}
                              onChange={(e) => updateShipmentEntry(entry.id, { vehicle_number: e.target.value })}
                              maxLength={50}
                              placeholder="เช่น 70-1234"
                              className="h-10 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-orange-400 focus:outline-none focus:ring-2 focus:ring-orange-200"
                            />
                          </label>
                          <label className="block min-w-0 text-xs font-medium text-gray-600">
                            <span className={index === 0 ? 'mb-1 block' : 'sr-only'}>เลขพัสดุ</span>
                            <input
                              type="text"
                              value={entry.tracking_number}
                              onChange={(e) => updateShipmentEntry(entry.id, { tracking_number: e.target.value })}
                              maxLength={100}
                              placeholder="กรอกเลขพัสดุ"
                              className="h-10 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-orange-400 focus:outline-none focus:ring-2 focus:ring-orange-200"
                            />
                          </label>
                          <label className="block min-w-0 text-xs font-medium text-gray-600">
                            <span className={index === 0 ? 'mb-1 block' : 'sr-only'}>จำนวนลัง</span>
                            <input
                              type="number"
                              min={1}
                              step={1}
                              value={entry.box_count}
                              onChange={(e) => updateShipmentEntry(entry.id, { box_count: e.target.value })}
                              placeholder="0"
                              className="h-10 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-orange-400 focus:outline-none focus:ring-2 focus:ring-orange-200"
                            />
                          </label>
                          <button
                            type="button"
                            onClick={() => removeShipmentEntry(entry.id)}
                            aria-label={`ลบข้อมูลขนส่งรายการที่ ${index + 1}`}
                            title="ลบรายการ"
                            className="flex h-10 w-full items-center justify-center rounded-lg border border-red-200 bg-red-50 text-lg font-bold text-red-600 hover:bg-red-100 sm:w-10"
                          >
                            <svg className="block h-4 w-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
                              <path strokeLinecap="round" d="m6 6 12 12M18 6 6 18" />
                            </svg>
                          </button>
                        </div>
                      ))}
                    </div>
                    <div className="mt-3 flex justify-end">
                      <button
                        type="button"
                        onClick={saveShipmentEntries}
                        disabled={saving || trackingSaving || noteSaving}
                        className="rounded-lg border border-blue-600 bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        {trackingSaving ? 'กำลังบันทึก...' : 'บันทึกข้อมูลขนส่ง'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              {(selectedPO.note || (selectedPO as any).inv_pr?.note) && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm space-y-1">
                  <div className="font-semibold text-amber-800 text-xs">หมายเหตุจากเอกสาร</div>
                  {(selectedPO as any).inv_pr?.note && (
                    <div className="text-amber-700"><span className="font-medium">PR:</span> {(selectedPO as any).inv_pr.note}</div>
                  )}
                  {selectedPO.note && (
                    <div className="text-amber-700"><span className="font-medium">PO:</span> {selectedPO.note}</div>
                  )}
                </div>
              )}
            </>
          )}

          {/* items table */}
          <div className="md:hidden space-y-2">
            {receiveItems.map((item, index) => {
              const qtyReceived = Number(item.qty_received) || 0
              const shortage = Math.max(item.qty_ordered - qtyReceived, 0)
              const imgUrl = getPublicUrl('product-images', item.product_code)
              return (
                <div key={`mobile-${item.product_id}-${index}`} className={`border rounded-lg p-3 space-y-2 ${shortage > 0 ? 'bg-red-50/40 border-red-200' : 'bg-white'}`}>
                  <div
                    className="min-w-0 truncate leading-snug text-gray-900"
                    title={`#${index + 1} · รหัส ${item.product_code} · ${item.product_name}`}
                  >
                    <span className="text-[11px] font-semibold text-gray-600 tabular-nums">#{index + 1}</span>
                    <span className="text-[11px] text-gray-300"> · </span>
                    <span className="text-[11px] text-gray-500">รหัส</span>{' '}
                    <span className="text-[11px] font-medium text-gray-800">{item.product_code}</span>
                    <span className="text-[11px] text-gray-300"> · </span>
                    <span className="text-[11px] text-gray-500">ชื่อ</span>{' '}
                    <span className="text-sm font-semibold text-gray-900">{item.product_name}</span>{' '}
                    <span className="text-[11px] font-semibold text-blue-700">หน่วย: {item.unit_name}</span>
                  </div>
                  <GRStockContext note={item.item_note} stock={item.current_stock} unitName={item.stock_unit_name} />
                  <div className="flex items-start gap-2">
                    <button
                      type="button"
                      onClick={() => { if (imgUrl) openZoomGallery([imgUrl], 0) }}
                      className="w-12 h-12 rounded bg-gray-200 overflow-hidden shrink-0 border self-start"
                    >
                      {imgUrl ? (
                        <img src={imgUrl} alt="" className="w-full h-full object-cover cursor-zoom-in" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }} />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-gray-400 text-[10px]">-</div>
                      )}
                    </button>
                    <div className={`grid ${isFollowUp ? 'grid-cols-4' : 'grid-cols-3'} gap-1.5 text-[11px] flex-1 min-w-0`}>
                      {isFollowUp && (
                        <div className="rounded bg-blue-50 px-1 py-1.5 text-center min-w-0">
                          <div className="text-gray-500 leading-tight truncate">รับแล้ว</div>
                          <div className="font-bold text-blue-700 mt-0.5 leading-tight tabular-nums">{item.qty_already_received.toLocaleString()}</div>
                        </div>
                      )}
                      <div className="rounded bg-gray-50 px-1 py-1.5 text-center min-w-0">
                        <div className="text-gray-500 leading-tight truncate">{isFollowUp ? 'ค้างรับ' : 'สั่ง'}</div>
                        <div className="font-bold mt-0.5 leading-tight text-gray-900 tabular-nums">{Number(item.qty_ordered).toLocaleString()}</div>
                      </div>
                      <div className="rounded bg-red-50 px-1 py-1.5 text-center min-w-0">
                        <div className="text-gray-500 leading-tight truncate">ขาด</div>
                        <div className="font-bold text-red-600 mt-0.5 leading-tight tabular-nums">{shortage.toLocaleString()}</div>
                      </div>
                      <div className="rounded bg-emerald-50 px-1 py-1.5 text-center min-w-0">
                        <div className="text-gray-500 leading-tight truncate">เกิน</div>
                        <div className="font-bold text-emerald-700 mt-0.5 leading-tight tabular-nums">{Math.max(qtyReceived - item.qty_ordered, 0).toLocaleString()}</div>
                      </div>
                    </div>
                  </div>

                  {/* รับ (แคบ) + ปุ่มรูป GR บรรทัดเดียว */}
                  <div className="flex items-end justify-between gap-3 pt-0.5">
                    <div className="shrink-0">
                      <label className="block text-xs text-gray-600 mb-1">รับ ({item.unit_name})</label>
                      <input
                        type="number"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        min={0}
                        step={1}
                        value={item.qty_received}
                        onFocus={() => {
                          if (item.qty_received === 0) updateReceiveItem(index, { qty_received: '' })
                        }}
                        onBlur={() => {
                          if (item.qty_received === '') updateReceiveItem(index, { qty_received: 0 })
                        }}
                        onChange={(e) => setReceiveQtyFromInput(index, e.target.value)}
                        onWheel={(e) => (e.target as HTMLInputElement).blur()}
                        className="w-24 px-3 py-2 border rounded-lg text-sm text-right bg-white text-gray-900 caret-gray-900"
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs text-gray-600">รูป GR (สูงสุด 5)</label>
                        <span className="text-[11px] text-gray-500">{item.images.length}/{MAX_ITEM_IMAGES}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <label htmlFor={`camera-mobile-${index}`} className="px-3 py-2 rounded-lg border text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer">
                          ถ่ายรูป
                        </label>
                        <input
                          id={`camera-mobile-${index}`}
                          type="file"
                          accept="image/*"
                          capture="environment"
                          onChange={(e) => {
                            addReceiveItemImages(index, e.target.files)
                            e.target.value = ''
                          }}
                          className="hidden"
                        />
                        <label htmlFor={`gallery-mobile-${index}`} className="px-3 py-2 rounded-lg border text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer">
                          เลือกรูป
                        </label>
                        <input
                          id={`gallery-mobile-${index}`}
                          type="file"
                          accept="image/*"
                          multiple
                          onChange={(e) => {
                            addReceiveItemImages(index, e.target.files)
                            e.target.value = ''
                          }}
                          className="hidden"
                        />
                      </div>
                    </div>
                  </div>

                  {item.images.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {item.images.map((image, imageIndex) => (
                        <div key={image.id} className="relative">
                          <button
                            type="button"
                            onClick={() => openZoomGallery(item.images.map((img) => img.previewUrl), imageIndex)}
                            className="block"
                          >
                            <img src={image.previewUrl} alt="" className="w-16 h-16 rounded border object-cover" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeReceiveItemImage(index, image.id)}
                            className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-red-600 text-white text-[10px]"
                            title="ลบรูป"
                          >
                            ×
                          </button>
                          <div className="mt-1 flex justify-center gap-1">
                            <button
                              type="button"
                              disabled={imageIndex === 0}
                              onClick={() => reorderReceiveItemImage(index, image.id, -1)}
                              className="px-1.5 py-0.5 text-[10px] border rounded text-gray-800 bg-white disabled:opacity-40"
                            >
                              ←
                            </button>
                            <button
                              type="button"
                              disabled={imageIndex === item.images.length - 1}
                              onClick={() => reorderReceiveItemImage(index, image.id, 1)}
                              className="px-1.5 py-0.5 text-[10px] border rounded text-gray-800 bg-white disabled:opacity-40"
                            >
                              →
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {shortage > 0 && (
                    <div>
                      <label className="block text-xs text-red-600 mb-1">หมายเหตุขาดส่ง</label>
                      <input
                        type="text"
                        value={item.shortage_note}
                        onChange={(e) => updateReceiveItem(index, { shortage_note: e.target.value })}
                        className="w-full px-2 py-1.5 border rounded-lg text-xs border-red-200 text-gray-900 placeholder:text-gray-400"
                        placeholder="ระบุเหตุผล..."
                      />
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          <div className="hidden md:block overflow-x-auto border rounded-lg">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b">
                  <th className="px-3 py-2.5 text-left font-semibold text-gray-600 w-14">รูป</th>
                  <th className="px-3 py-2.5 text-center font-semibold text-gray-600 w-14">ลำดับ</th>
                  <th className="px-3 py-2.5 text-left font-semibold text-gray-600 min-w-[260px]">สินค้า</th>
                  {isFollowUp && (
                    <th className="px-3 py-2.5 text-right font-semibold text-gray-600 w-24">รับแล้ว</th>
                  )}
                  <th className="px-3 py-2.5 text-right font-semibold text-gray-600 w-24">{isFollowUp ? 'ค้างรับ' : 'สั่ง'}</th>
                  <th className="px-3 py-2.5 text-right font-semibold text-gray-600 w-28">รับ</th>
                  <th className="px-3 py-2.5 text-right font-semibold text-gray-600 w-20">ขาด</th>
                  <th className="px-3 py-2.5 text-right font-semibold text-gray-600 w-20">เกิน</th>
                  <th className="px-3 py-2.5 text-left font-semibold text-gray-600 w-72">รูป GR (สูงสุด 5)</th>
                  <th className="px-3 py-2.5 text-left font-semibold text-gray-600 w-40">หมายเหตุขาดส่ง</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {receiveItems.map((item, index) => {
                  const qtyReceived = Number(item.qty_received) || 0
                  const shortage = Math.max(item.qty_ordered - qtyReceived, 0)
                  const excess = Math.max(qtyReceived - item.qty_ordered, 0)
                  const imgUrl = getPublicUrl('product-images', item.product_code)
                  return (
                    <tr key={`${item.product_id}-${index}`} className={shortage > 0 ? 'bg-red-50/50' : ''}>
                      <td className="px-3 py-2">
                        <button
                          type="button"
                          onClick={() => { if (imgUrl) openZoomGallery([imgUrl], 0) }}
                          disabled={!imgUrl}
                          title={imgUrl ? 'คลิกเพื่อดูรูปขยาย' : undefined}
                          className="w-10 h-10 rounded bg-gray-200 overflow-hidden block hover:ring-2 hover:ring-blue-400 transition disabled:cursor-default"
                        >
                          {imgUrl ? (
                            <img src={imgUrl} alt="" className="w-full h-full object-cover cursor-zoom-in" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }} />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-gray-400 text-[10px]">-</div>
                          )}
                        </button>
                      </td>
                      <td className="px-3 py-2 text-center text-gray-700 tabular-nums font-medium">{index + 1}</td>
                      <td className="px-3 py-2">
                        <div className="text-xs">
                          <span className="text-gray-500">รหัสสินค้า </span>
                          <span className="font-medium text-gray-900">{item.product_code}</span>
                        </div>
                        <div className="text-xs mt-0.5 break-words">
                          <span className="text-gray-500">ชื่อสินค้า </span>
                          <span className="font-medium text-gray-900">{item.product_name}</span>
                          <span className="ml-2 text-[11px] font-semibold text-blue-700">หน่วย: {item.unit_name}</span>
                        </div>
                        <GRStockContext note={item.item_note} stock={item.current_stock} unitName={item.stock_unit_name} />
                      </td>
                      {isFollowUp && (
                        <td className="px-3 py-2 text-right text-blue-600 font-medium">{item.qty_already_received.toLocaleString()}</td>
                      )}
                      <td className="px-3 py-2 text-right text-gray-600">{Number(item.qty_ordered).toLocaleString()}</td>
                      <td className="px-3 py-2">
                        <input
                          type="number"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          min={0}
                          step={1}
                          value={item.qty_received}
                          onFocus={() => {
                            if (item.qty_received === 0) updateReceiveItem(index, { qty_received: '' })
                          }}
                          onBlur={() => {
                            if (item.qty_received === '') updateReceiveItem(index, { qty_received: 0 })
                          }}
                          onChange={(e) => setReceiveQtyFromInput(index, e.target.value)}
                          onWheel={(e) => (e.target as HTMLInputElement).blur()}
                          className="w-full px-2 py-1.5 border rounded-lg text-sm text-right bg-white text-gray-900 caret-gray-900"
                        />
                      </td>
                      <td className="px-3 py-2 text-right">
                        {shortage > 0 ? (
                          <span className="text-red-600 font-semibold">{shortage.toLocaleString()}</span>
                        ) : (
                          <span className="text-green-600">-</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {excess > 0 ? (
                          <span className="text-emerald-700 font-semibold">{excess.toLocaleString()}</span>
                        ) : (
                          <span className="text-gray-400">-</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <label htmlFor={`camera-desktop-${index}`} className="px-2 py-1.5 rounded-lg border text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer">
                              ถ่ายรูป
                            </label>
                            <input
                              id={`camera-desktop-${index}`}
                              type="file"
                              accept="image/*"
                              capture="environment"
                              onChange={(e) => {
                                addReceiveItemImages(index, e.target.files)
                                e.target.value = ''
                              }}
                              className="hidden"
                            />
                            <label htmlFor={`gallery-desktop-${index}`} className="px-2 py-1.5 rounded-lg border text-xs font-medium text-gray-700 hover:bg-gray-50 cursor-pointer">
                              เลือกรูป
                            </label>
                            <input
                              id={`gallery-desktop-${index}`}
                              type="file"
                              accept="image/*"
                              multiple
                              onChange={(e) => {
                                addReceiveItemImages(index, e.target.files)
                                e.target.value = ''
                              }}
                              className="hidden"
                            />
                            <span className="text-[11px] text-gray-500 whitespace-nowrap">
                              {item.images.length}/{MAX_ITEM_IMAGES}
                            </span>
                          </div>
                          {item.images.length > 0 && (
                            <div className="flex flex-wrap gap-2">
                              {item.images.map((image, imageIndex) => (
                                <div key={image.id} className="relative">
                                  <img src={image.previewUrl} alt="" className="w-14 h-14 rounded border object-cover" />
                                  <div className="absolute -top-1 -right-1 flex gap-1">
                                    <button
                                      type="button"
                                      onClick={() => removeReceiveItemImage(index, image.id)}
                                      className="w-5 h-5 rounded-full bg-red-600 text-white text-[10px]"
                                      title="ลบรูป"
                                    >
                                      ×
                                    </button>
                                  </div>
                                  <div className="mt-1 flex justify-center gap-1">
                                    <button
                                      type="button"
                                      disabled={imageIndex === 0}
                                      onClick={() => reorderReceiveItemImage(index, image.id, -1)}
                                      className="px-1.5 py-0.5 text-[10px] border rounded disabled:opacity-40"
                                      title="เลื่อนซ้าย"
                                    >
                                      ←
                                    </button>
                                    <button
                                      type="button"
                                      disabled={imageIndex === item.images.length - 1}
                                      onClick={() => reorderReceiveItemImage(index, image.id, 1)}
                                      className="px-1.5 py-0.5 text-[10px] border rounded disabled:opacity-40"
                                      title="เลื่อนขวา"
                                    >
                                      →
                                    </button>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        {shortage > 0 && (
                          <input
                            type="text"
                            value={item.shortage_note}
                            onChange={(e) => updateReceiveItem(index, { shortage_note: e.target.value })}
                            className="w-full px-2 py-1.5 border rounded-lg text-xs border-red-200 text-gray-900 placeholder:text-gray-400"
                            placeholder="ระบุเหตุผล..."
                          />
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              <tfoot>
                <tr className="bg-gray-50 border-t">
                  <td colSpan={isFollowUp ? 4 : 3} className="px-3 py-2.5 text-right font-semibold text-gray-700">รวม</td>
                  <td className="px-3 py-2.5 text-right font-medium">{totalOrdered.toLocaleString()}</td>
                  <td className="px-3 py-2.5 text-right font-medium">{totalReceived.toLocaleString()}</td>
                  <td className="px-3 py-2.5 text-right font-semibold text-red-600">
                    {hasShortage ? totalShortage.toLocaleString() : '-'}
                  </td>
                  <td className="px-3 py-2.5 text-right font-semibold text-emerald-700">
                    {hasExcess ? totalExcess.toLocaleString() : '-'}
                  </td>
                  <td></td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
          </div>

          {hasShortage && (
            <div className="bg-red-50 border border-red-200 rounded-lg p-3">
              <label className="block text-xs text-red-600 font-medium mb-1">หมายเหตุภาพรวมของขาดส่ง</label>
              <input
                type="text"
                value={shortageNote}
                onChange={(e) => setShortageNote(e.target.value)}
                className="w-full px-3 py-2 border border-red-200 rounded-lg text-sm"
                placeholder="เช่น ติดตามส่งรอบหน้า..."
              />
            </div>
          )}

          {selectedPO && (
            <div className="space-y-3 rounded-lg border p-3">
              <div className="grid gap-3 sm:grid-cols-3">
                {([[FREIGHT_LABELS.origin, selectedPO.intl_shipping_cost_thb], [FREIGHT_LABELS.inbound, selectedPO.inbound_freight_thb]] as const).map(([label, amount]) => (
                  <div key={label} className="rounded-lg bg-blue-50 p-3 text-sm">
                    <div className="text-xs text-blue-700">{label}</div>
                    <div className="font-semibold">{freightEstimate(amount, (selectedPO.inv_po_items ?? []).reduce((sum, item) => sum + Number(item.qty), 0))}</div>
                  </div>
                ))}
                <div className="rounded-lg bg-blue-50 p-3 text-sm">
                  <div className="text-xs text-blue-700">{FREIGHT_LABELS.domestic}</div>
                  <div className="font-semibold">{freightEstimate(domCost === '' ? null : Number(domCost), totalReceived)}</div>
                </div>
              </div>
              {canSeeFinancial && <button type="button" disabled={freightLoading || saving} onClick={() => { void openFreightEditor(selectedPO.id) }}
                className="rounded-lg border px-3 py-2 text-sm font-semibold text-blue-700 disabled:opacity-50">แก้ไขค่าขนส่งของ PO</button>}
            </div>
          )}

          {canEnterGrShipping && (
            <div className="border rounded-lg">
              <button
                onClick={() => setShippingExpanded(!shippingExpanded)}
                className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                <span>ค่าขนส่งในประเทศ (ไม่บังคับ)</span>
                <svg className={`w-4 h-4 transition-transform ${shippingExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </button>
              {shippingExpanded && (
                <div className="px-4 pb-4 space-y-3 border-t">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-3">
                    <div>
                      <label className="block text-xs text-gray-500 mb-1">ชื่อบริษัทขนส่ง</label>
                      <input
                        type="text"
                        value={domCompany}
                        onChange={(e) => setDomCompany(e.target.value)}
                        className="w-full px-3 py-2 border rounded-lg text-sm"
                        placeholder="เช่น Kerry, Flash, J&T..."
                      />
                    </div>
                    <div>
                      <label className="block text-xs text-gray-500 mb-1">ค่าขนส่งรวม (บาท)</label>
                      <input
                        type="number"
                        min={0}
                        step={0.01}
                        value={domCost}
                        onChange={(e) => setDomCost(e.target.value)}
                        onWheel={(e) => (e.target as HTMLInputElement).blur()}
                        className="w-full px-3 py-2 border rounded-lg text-sm"
                        placeholder="0.00"
                      />
                    </div>
                  </div>
                  {costPerPiece > 0 && (
                    <div className="bg-blue-50 rounded-lg p-3 text-sm">
                      <span className="text-blue-600">ต้นทุนขนส่งต่อชิ้น:</span>{' '}
                      <span className="font-bold text-blue-800">{costPerPiece.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })} บาท</span>
                      <span className="text-xs text-gray-500 ml-2">({Number(domCost).toLocaleString()} / {totalReceived.toLocaleString()} ชิ้น)</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* note */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">หมายเหตุ</label>
            <textarea
              value={grNote}
              disabled={noteSaving}
              onChange={(e) => setGrNote(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm resize-y"
              rows={6}
              placeholder="หมายเหตุเพิ่มเติม (ถ้ามี)"
            />
            <div className="mt-2 flex justify-end">
              <button
                type="button"
                onClick={saveReceivingNote}
                disabled={saving || trackingSaving || noteSaving}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {noteSaving ? 'กำลังบันทึก...' : 'บันทึก'}
              </button>
            </div>
          </div>

          <div className="flex justify-end gap-3 pt-2 border-t border-gray-200">
            <button type="button" onClick={handleReceive} disabled={saving || trackingSaving || noteSaving} className="px-5 py-2.5 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50 text-sm font-semibold">
              {saving ? 'กำลังบันทึก...' : hasExcess ? 'รับเกิน' : hasShortage ? 'รับบางส่วน' : 'รับเข้าคลัง'}
            </button>
          </div>
        </div>
      </Modal>

      {/* ── Detail Modal ── */}
      <Modal open={!!viewing && !cancelOpen} onClose={() => setViewing(null)} contentClassName="max-w-4xl">
        <div className="p-6 space-y-5 text-gray-900">
          {detailLoading ? (
            <div className="flex justify-center py-12">
              <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-emerald-500" />
            </div>
          ) : viewing ? (
            <>
              <div className="flex items-start justify-between pr-14">
                <div>
                  <h2 className="text-xl font-bold text-gray-900">รายละเอียด GR</h2>
                  <div className="text-sm text-gray-500 mt-1">
                    เลขที่: <span className="font-semibold text-gray-800">{viewing.gr_no}</span>
                  </div>
                  {(viewing as any).inv_po?.po_no && (
                    <div className="text-sm text-gray-500">
                      PO: <span className="font-semibold text-gray-800">{(viewing as any).inv_po.po_no}</span>
                    </div>
                  )}
                </div>
                <span className={`inline-flex items-center justify-center text-center leading-tight px-3 py-1 rounded-full text-xs font-semibold shrink-0 min-w-[64px] ${(STATUS_MAP[viewing.status] || { color: 'bg-gray-100 text-gray-700' }).color}`}>
                  {(STATUS_MAP[viewing.status] || { label: viewing.status }).label}
                </span>
              </div>

              <div className="rounded-lg border border-violet-100 bg-violet-50/60 p-3">
                <div className="mb-2 text-xs font-semibold text-violet-800">ข้อมูลขนส่ง</div>
                {getPOShipmentEntries(viewing.inv_po).length > 0 ? (
                  <div className="overflow-hidden rounded-lg border border-violet-100 bg-white">
                    {getPOShipmentEntries(viewing.inv_po).map((entry, index) => (
                      <div key={`${entry.vehicle_number}-${entry.tracking_number}-${index}`} className="grid grid-cols-1 gap-2 border-b border-violet-100 p-3 text-sm last:border-b-0 sm:grid-cols-[1fr_1.5fr_100px]">
                        <div className="min-w-0">
                          <div className="text-[11px] text-gray-500">เลขรถ</div>
                          <div className="break-words font-medium text-gray-900">{entry.vehicle_number || '-'}</div>
                        </div>
                        <div className="min-w-0">
                          <div className="text-[11px] text-gray-500">เลขพัสดุ</div>
                          <div className="break-words font-semibold text-violet-700">{entry.tracking_number || '-'}</div>
                        </div>
                        <div>
                          <div className="text-[11px] text-gray-500">จำนวนลัง</div>
                          <div className="font-medium text-gray-900">{entry.box_count > 0 ? entry.box_count.toLocaleString() : '-'}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-sm text-gray-400">-</div>
                )}
              </div>

              {/* meta */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                <div className="bg-gray-50 rounded-lg p-3">
                  <div className="text-gray-500 text-xs">วันที่รับ</div>
                  <div className="font-medium text-gray-900">{viewing.received_at ? new Date(viewing.received_at).toLocaleString('th-TH') : '-'}</div>
                </div>
                <div className="bg-amber-50 rounded-lg p-3">
                  <div className="text-amber-700 text-xs">กำหนดเข้า (จาก PO)</div>
                  <div className="font-medium text-amber-800">{formatDateThai(viewing.inv_po?.expected_arrival_date)}</div>
                </div>
                <div className="bg-gray-50 rounded-lg p-3">
                  <div className="text-gray-500 text-xs">ผู้รับสินค้า</div>
                  <div className="font-medium text-gray-900">{viewing.received_by ? userMap[viewing.received_by] || '-' : '-'}</div>
                </div>
                {viewing.dom_shipping_company && (
                  <div className="bg-blue-50 rounded-lg p-3">
                    <div className="text-blue-600 text-xs">บริษัทขนส่ง</div>
                    <div className="font-medium text-blue-900">{viewing.dom_shipping_company}</div>
                  </div>
                )}
              </div>
              {(
                <div className="space-y-2">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
                    {([
                      [FREIGHT_LABELS.origin, viewing.inv_po?.intl_shipping_cost_thb, detailCostMeta.poTotalOrdered],
                      [FREIGHT_LABELS.inbound, viewing.inv_po?.inbound_freight_thb, detailCostMeta.poTotalOrdered],
                      [FREIGHT_LABELS.domestic, viewing.dom_shipping_cost, detailCostMeta.grTotalReceived],
                    ] as const).map(([label, amount, quantity]) => (
                      <div key={label} className="bg-blue-50 rounded-lg p-3">
                        <div className="text-blue-600 text-xs">{label}</div>
                        <div className="font-medium text-blue-900">{freightEstimate(amount, quantity)}</div>
                      </div>
                    ))}
                  </div>
                  {canSeeFinancial && viewing.po_id && ['partial', 'received'].includes(viewing.status) && (
                    <button type="button" disabled={freightLoading} onClick={() => { if (viewing.po_id) void openFreightEditor(viewing.po_id, viewing) }}
                      className="rounded-lg border px-3 py-2 text-sm font-semibold text-blue-700 disabled:opacity-50">แก้ไขค่าขนส่ง</button>
                  )}
                </div>
              )}

              {/* items */}
              <div className="md:hidden space-y-3">
                {(viewing.inv_gr_items || []).map((item: any) => {
                  const prod = item.pr_products
                  const productImageUrl = prod ? getPublicUrl('product-images', prod.product_code) : ''
                  const orderQty = Number(item.qty_ordered || 0)
                  const receivedQty = Number(item.qty_received || 0)
                  const shortage = Number(item.qty_shortage || 0)
                  const excess = Math.max(receivedQty - orderQty, 0)
                  const baseUnitPrice = item.product_id ? detailCostMeta.unitPriceByProductId[item.product_id] : undefined
                  const hasCostFormulaParts =
                    baseUnitPrice != null ||
                    detailCostMeta.intlShippingPerPiece != null ||
                    detailCostMeta.domShippingPerPiece != null
                  const unitCostPerPiece = hasCostFormulaParts
                    ? (Number(baseUnitPrice) || 0) +
                      (detailCostMeta.intlShippingPerPiece || 0) +
                      (detailCostMeta.domShippingPerPiece || 0)
                    : null
                  const receiveImages = [...(item.inv_gr_item_images || [])].sort((a: any, b: any) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0))
                  return (
                    <div key={item.id} className="border rounded-lg p-3 bg-white space-y-3">
                      <div className="flex items-start gap-3">
                        <div className="w-12 h-12 rounded bg-gray-200 overflow-hidden border shrink-0">
                          {productImageUrl ? (
                            <img src={productImageUrl} alt="" className="w-full h-full object-cover" />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-gray-400 text-[10px]">-</div>
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="font-semibold text-gray-900 text-sm">{prod?.product_code || '-'}</div>
                          <div className="font-medium text-gray-800 text-sm break-words">{prod?.product_name || '-'}</div>
                          <div className="text-xs font-semibold text-blue-700">หน่วย: {prod?.unit_name || 'ชิ้น'}</div>
                        </div>
                      </div>
                      <div className={`grid ${canSeeFinancial ? 'grid-cols-5' : 'grid-cols-4'} gap-2 text-xs`}>
                        <div className="rounded bg-gray-50 p-2 text-center">
                          <div className="text-gray-500">สั่ง</div>
                          <div className="font-semibold text-gray-900">{orderQty.toLocaleString()}</div>
                        </div>
                        <div className="rounded bg-blue-50 p-2 text-center">
                          <div className="text-blue-700">รับ</div>
                          <div className="font-semibold text-blue-900">{receivedQty.toLocaleString()}</div>
                        </div>
                        <div className="rounded bg-red-50 p-2 text-center">
                          <div className="text-red-600">ขาด</div>
                          <div className="font-semibold text-red-700">{shortage.toLocaleString()}</div>
                        </div>
                        <div className="rounded bg-emerald-50 p-2 text-center">
                          <div className="text-emerald-700">เกิน</div>
                          <div className="font-semibold text-emerald-800">{excess.toLocaleString()}</div>
                        </div>
                        {canSeeFinancial && (
                          <div className="rounded bg-purple-50 p-2 text-center">
                            <div className="text-purple-700">ต้นทุนรวม</div>
                            <div className="font-semibold text-purple-900">{unitCostPerPiece != null ? `${formatMoney(unitCostPerPiece, 2, 4)} บาท` : '-'}</div>
                          </div>
                        )}
                      </div>
                      <div>
                        <div className="text-xs text-gray-600 mb-1">รูปตรวจรับ</div>
                        {receiveImages.length > 0 ? (
                          <div className="flex flex-wrap gap-2">
                            {receiveImages.map((image: any, imageIndex: number) => (
                              <img
                                key={image.id}
                                src={getStoragePublicUrl(image.storage_bucket, image.storage_path)}
                                alt=""
                                className="w-14 h-14 rounded border object-cover cursor-zoom-in"
                                onClick={() =>
                                  openZoomGallery(
                                    receiveImages.map((img: any) => getStoragePublicUrl(img.storage_bucket, img.storage_path)),
                                    imageIndex
                                  )
                                }
                              />
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-gray-400">-</span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
              <div className="hidden md:block overflow-x-auto border rounded-lg">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-gray-50 border-b">
                      <th className="px-3 py-2.5 text-left font-semibold text-gray-600 w-14">รูป</th>
                      <th className="px-3 py-2.5 text-left font-semibold text-gray-600">สินค้า</th>
                      <th className="px-3 py-2.5 text-right font-semibold text-gray-600">สั่ง</th>
                      <th className="px-3 py-2.5 text-right font-semibold text-gray-600">รับ</th>
                      <th className="px-3 py-2.5 text-right font-semibold text-gray-600">ขาด</th>
                      <th className="px-3 py-2.5 text-right font-semibold text-gray-600">เกิน</th>
                      {canSeeFinancial && (
                        <th className="px-3 py-2.5 text-right font-semibold text-gray-600">ต้นทุนรวม</th>
                      )}
                      <th className="px-3 py-2.5 text-left font-semibold text-gray-600">รูปตรวจรับ</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {(viewing.inv_gr_items || []).map((item: any) => {
                      const prod = item.pr_products
                      const imgUrl = prod ? getPublicUrl('product-images', prod.product_code) : ''
                      const orderQty = Number(item.qty_ordered || 0)
                      const receivedQty = Number(item.qty_received || 0)
                      const shortage = Number(item.qty_shortage || 0)
                      const excess = Math.max(receivedQty - orderQty, 0)
                      const baseUnitPrice = item.product_id ? detailCostMeta.unitPriceByProductId[item.product_id] : undefined
                      const hasCostFormulaParts =
                        baseUnitPrice != null ||
                        detailCostMeta.intlShippingPerPiece != null ||
                        detailCostMeta.domShippingPerPiece != null
                      const unitCostPerPiece = hasCostFormulaParts
                        ? (Number(baseUnitPrice) || 0) +
                          (detailCostMeta.intlShippingPerPiece || 0) +
                          (detailCostMeta.domShippingPerPiece || 0)
                        : null
                      const receiveImages = [...(item.inv_gr_item_images || [])].sort((a: any, b: any) => {
                        const aOrder = Number(a.sort_order) || 0
                        const bOrder = Number(b.sort_order) || 0
                        return aOrder - bOrder
                      })
                      return (
                        <tr key={item.id} className={shortage > 0 ? 'bg-red-50/50' : ''}>
                          <td className="px-3 py-2">
                            <div className="w-10 h-10 rounded bg-gray-200 overflow-hidden">
                              {imgUrl ? (
                                <img src={imgUrl} alt="" className="w-full h-full object-cover" onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }} />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-gray-400 text-[10px]">-</div>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2">
                            <div className="font-medium text-gray-900">{prod?.product_code || '-'}</div>
                            <div className="text-sm text-gray-700 break-words">{prod?.product_name || '-'}</div>
                            <div className="text-xs font-semibold text-blue-700">หน่วย: {prod?.unit_name || 'ชิ้น'}</div>
                          </td>
                          <td className="px-3 py-2 text-right text-gray-600">{item.qty_ordered != null ? orderQty.toLocaleString() : '-'}</td>
                          <td className="px-3 py-2 text-right font-medium">{receivedQty.toLocaleString()}</td>
                          <td className="px-3 py-2 text-right">
                            {shortage > 0 ? (
                              <span className="text-red-600 font-semibold">{shortage.toLocaleString()}</span>
                            ) : (
                              <span className="text-green-600">-</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {excess > 0 ? (
                              <span className="text-emerald-700 font-semibold">{excess.toLocaleString()}</span>
                            ) : (
                              <span className="text-gray-400">-</span>
                            )}
                          </td>
                          {canSeeFinancial && (
                            <td className="px-3 py-2 text-right text-gray-600">
                              {unitCostPerPiece != null ? `${formatMoney(unitCostPerPiece, 2, 4)} บาท` : '-'}
                            </td>
                          )}
                          <td className="px-3 py-2">
                            {receiveImages.length > 0 ? (
                              <div className="flex flex-wrap gap-2">
                                {receiveImages.map((image: any, imageIndex: number) => (
                                  <button
                                    key={image.id}
                                    type="button"
                                    className="rounded border"
                                    onClick={() =>
                                      openZoomGallery(
                                        receiveImages.map((img: any) => getStoragePublicUrl(img.storage_bucket, img.storage_path)),
                                        imageIndex
                                      )
                                    }
                                  >
                                    <img
                                      src={getStoragePublicUrl(image.storage_bucket, image.storage_path)}
                                      alt=""
                                      className="w-12 h-12 rounded object-cover cursor-zoom-in"
                                    />
                                  </button>
                                ))}
                              </div>
                            ) : (
                              <span className="text-xs text-gray-400">-</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
                <div className="bg-amber-50 rounded-lg p-3">
                  <span className="text-amber-700 font-medium">หมายเหตุ PR:</span>{' '}
                  <span className="text-gray-800">{viewing.inv_po?.inv_pr?.note?.trim() || '-'}</span>
                </div>
                <div className="bg-blue-50 rounded-lg p-3">
                  <span className="text-blue-600 font-medium">หมายเหตุ PO:</span>{' '}
                  <span className="text-gray-800">{viewing.inv_po?.note?.trim() || '-'}</span>
                </div>
                <div className="bg-blue-50 rounded-lg p-3">
                  <span className="text-blue-600 font-medium">หมายเหตุ GR:</span>{' '}
                  <span className="text-gray-800">{viewing.note?.trim() || '-'}</span>
                </div>
                <div className="bg-red-50 rounded-lg p-3">
                  <span className="text-red-600 font-medium">หมายเหตุของขาดส่ง:</span>{' '}
                  <span className="text-gray-800">{viewing.shortage_note?.trim() || '-'}</span>
                </div>
              </div>

              {viewing.status === 'cancelled' && viewing.cancelled_at && (
                <div className="rounded-lg bg-red-50 p-3 text-sm text-red-800">
                  <p className="font-semibold">{viewing.cancelled_with_po ? 'ยกเลิก GR และ PO' : 'ยกเลิก GR'} เมื่อ {new Date(viewing.cancelled_at).toLocaleString('th-TH')}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words">{viewing.cancellation_reason}</p>
                </div>
              )}
              {canCancelGR && viewing.po_id && ['received', 'partial'].includes(viewing.status) && (
                <div className="flex justify-end border-t pt-4">
                  <button type="button" className="rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50"
                    onClick={() => { setCancelPO(false); setCancelReason(''); setCancelError(''); setCancelOpen(true) }}>
                    ยกเลิกใบรับสินค้า
                  </button>
                </div>
              )}
            </>
          ) : null}
        </div>
      </Modal>

      {freightEditor && <PurchaseFreightModal po={freightEditor.po} gr={freightEditor.gr}
        canReview={user?.role === 'account' || user?.role === 'superadmin'} onClose={() => setFreightEditor(null)}
        onSaved={() => { void refreshAfterFreight() }} />}

      <Modal open={cancelOpen && !!viewing} onClose={() => { if (!cancelSaving) setCancelOpen(false) }}
        showCloseButton={!cancelSaving} ariaLabelledby="cancel-gr-title" contentClassName="max-w-md">
        <form onSubmit={handleCancelGR} className="space-y-4 p-5 text-gray-900">
          <h2 id="cancel-gr-title" className="pr-8 text-lg font-bold">ยกเลิกใบรับ {viewing?.gr_no}</h2>
          <p className="text-sm text-gray-600">ระบบจะย้อนยอดและต้นทุนจากล็อตของใบรับนี้ หากมีการเบิกหรือตัดล็อตแล้ว จะยกเลิกไม่ได้</p>
          <fieldset disabled={cancelSaving} className="space-y-3">
            {canCancelPO && (
              <label className="flex items-start gap-2 rounded-lg border p-3 text-sm">
                <input type="checkbox" checked={cancelPO} onChange={(event) => setCancelPO(event.target.checked)} className="mt-0.5" />
                <span>ยกเลิก PO {viewing?.inv_po?.po_no} ด้วย</span>
              </label>
            )}
            <p className="text-sm text-gray-600">{cancelPO ? 'PO เดิมจะถูกยกเลิกและใช้รับสินค้าอีกไม่ได้' : 'ระบบจะคืนยอดรับให้ PO เดิม และปรับสถานะตามยอดที่ยังรับอยู่'}</p>
            <label className="block text-sm font-semibold">
              เหตุผลการยกเลิก
              <textarea value={cancelReason} onChange={(event) => setCancelReason(event.target.value)}
                maxLength={500} rows={3} className="mt-1 block w-full rounded-lg border px-3 py-2 font-normal" />
            </label>
          </fieldset>
          {cancelError && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{cancelError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" disabled={cancelSaving} onClick={() => setCancelOpen(false)} className="rounded-lg border px-4 py-2 text-sm">กลับ</button>
            <button type="submit" disabled={cancelSaving} className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {cancelSaving ? 'กำลังยกเลิก…' : cancelPO ? 'ยืนยันยกเลิก GR และ PO' : 'ยืนยันยกเลิก GR'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal open={!!pendingImageSelection} onClose={closePendingImageSelection} closeOnBackdropClick={false} contentClassName="max-w-lg">
        <div className="p-5 space-y-4 text-gray-900">
          <h3 className="text-lg font-bold text-gray-900">ตรวจสอบรูปก่อนเพิ่ม</h3>
          <p className="text-xs text-gray-500">ตรวจสอบรูปให้ถูกต้อง แล้วกดเพิ่มรูป</p>
          <div className="grid grid-cols-3 gap-2 max-h-[45vh] overflow-y-auto">
            {(pendingImageSelection?.drafts || []).map((img) => (
              <img key={img.id} src={img.previewUrl} alt="" className="w-full aspect-square object-cover rounded border" />
            ))}
          </div>
          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-2 pt-2 border-t border-gray-200">
            <button
              type="button"
              onClick={confirmPendingImageSelection}
              className="w-full sm:w-auto px-4 py-2.5 bg-emerald-600 text-white rounded-lg text-sm font-semibold hover:bg-emerald-700"
            >
              เพิ่มรูป
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={!!zoomGallery} onClose={closeZoomGallery} closeOnBackdropClick contentClassName="max-w-3xl">
        <div className="p-3 relative">
          {zoomGallery && zoomGallery.images.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => moveZoomGallery(-1)}
                className="absolute left-2 top-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full bg-black/60 text-white text-lg leading-none"
                aria-label="รูปก่อนหน้า"
              >
                ‹
              </button>
              <button
                type="button"
                onClick={() => moveZoomGallery(1)}
                className="absolute right-2 top-1/2 -translate-y-1/2 z-10 w-9 h-9 rounded-full bg-black/60 text-white text-lg leading-none"
                aria-label="รูปถัดไป"
              >
                ›
              </button>
              <div className="absolute bottom-2 left-1/2 -translate-x-1/2 z-10 px-2.5 py-1 rounded-full bg-black/60 text-white text-xs">
                {zoomGallery.index + 1}/{zoomGallery.images.length}
              </div>
            </>
          )}
          {activeZoomImageUrl && (
            <img src={activeZoomImageUrl} alt="" className="w-full max-h-[75vh] object-contain rounded" />
          )}
        </div>
      </Modal>
      <Modal open={etaEditOpen} onClose={() => setEtaEditOpen(false)} closeOnBackdropClick={false} contentClassName="max-w-md">
        <div className="p-6 space-y-4 text-gray-900">
          <h2 className="text-lg font-bold text-gray-900">แก้ไขกำหนดรับเข้า</h2>
          {etaEditPO && (
            <div className="bg-orange-50 rounded-lg p-3 text-sm text-orange-800">
              PO: <span className="font-semibold">{etaEditPO.po_no}</span>
            </div>
          )}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">วันที่กำหนดเข้า</label>
            <input
              type="date"
              value={etaEditDate}
              onChange={(e) => setEtaEditDate(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg text-sm text-gray-900"
            />
          </div>
          <div className="flex justify-end gap-3 pt-2 border-t border-gray-200">
            <button
              type="button"
              onClick={saveEtaEdit}
              disabled={etaSaving}
              className="px-4 py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 disabled:opacity-50 text-sm font-semibold"
            >
              {etaSaving ? 'กำลังบันทึก...' : 'บันทึก'}
            </button>
          </div>
        </div>
      </Modal>
      {MessageModal}
      {ConfirmModal}
    </div>
  )
}
