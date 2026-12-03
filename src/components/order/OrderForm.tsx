import { calculateWithholding, orderReceivable, taxInvoiceErrors, emptyTaxAddress } from '../../lib/taxInvoice'
import TaxInvoiceFields, { type TaxInvoiceFieldsValue } from './TaxInvoiceFields'
import { canCorrectMarketplaceItem, preserveUnflaggedMarketplaceFields } from '../../lib/marketplaceCorrections'
import { resolveFieldEnabled } from '../../lib/productFieldRules'
import { isMarketplaceImportedFieldLocked, isMarketplaceReviewLocked, normalizeMarketplaceItem } from '../../lib/marketplaceItemGuards'
import { itemUidSequence, sortOrderItemsForEditing } from '../../lib/orderItemExportSort'
import { parseWebOrderRows } from '../../lib/webOrderImport'
import React, { useState, useEffect, useRef, useMemo, forwardRef, useImperativeHandle } from 'react'
import { createPortal } from 'react-dom'
import { fetchReservationStock, saveReservationOrderItems } from '../../lib/stockReservations'
import { supabase } from '../../lib/supabase'
import { fetchAllSupabasePagesResult } from '../../lib/supabasePagination'
import { Order, OrderItem, OrderStatus, Product, CartoonPattern, BankSetting } from '../../types'
import { useAuthContext } from '../../contexts/AuthContext'
import { uploadMultipleToStorage, verifyMultipleSlipsFromStorage } from '../../lib/slipVerification'
import { parseAddressText, type SubDistrictOption } from '../../lib/thaiAddress'
import VerificationResultModal, { type AmountStatus, type VerificationResultType } from './VerificationResultModal'
import {
  computePostSlipVerificationStatus,
  fetchOrderOwnerSalesRole,
  nonPumpDesignChecked,
} from '../../lib/postSlipVerificationStatus'
import { mapWyCustomerFields } from '../../lib/wyCustomerMapping'
import Modal from '../ui/Modal'
import { CoverPatternPicker } from '../ui/CoverPattern'
import { COVER_PRODUCT_CODE, readCoverPattern, writeCoverPattern } from '../../lib/coverPatterns'
import { checkSalesDiscount, discountBlocksCompletion, maySkipSlip, DISCOUNT_STATUS, type DiscountCheck, type DiscountPreview } from '../../lib/salesDiscountApproval'
import * as XLSX from 'xlsx'
import * as Papa from 'papaparse'
import { countThaiBillChars } from '../../lib/thaiBillCharCount'
import { isAdminOrSuperadmin, normalizeRole } from '../../config/accessPolicy'
import { generateBillNo } from '../../lib/billNo'
import { findWyProduct } from '../../lib/wyProductMatcher'
import { calculateChargeableItemsTotal } from '../../lib/orderItemPricing'
import {
  findJumboSharpenerGiftProduct,
  findTubeGiftProduct,
  getJumboSharpenerEligibleQuantity,
  getTubeEligibleQuantity,
  isJumboSharpenerAutoGiftItem,
  isTubeAutoGiftItem,
  JUMBO_SHARPENER_GIFT_PRODUCT_CODE,
  reconcileJumboSharpenerGiftItems,
  reconcileTubeGiftItems,
  TUBE_GIFT_PRODUCT_CODE,
} from '../../lib/orderAutoGifts'
import { buildIlikeOr } from '../../lib/searchFilter'
import { resolveBillFulfillmentMethod } from '../../lib/channelBehavior'
import { getMissingCustomerShippingFields } from '../../lib/orderCustomerValidation'
import { cancelOrderWithAudit } from '../../lib/orderCancellation'
import CancelOrderModal from './CancelOrderModal'
import {
  evaluatePromotions,
  promotionApplicationLimit,
  promotionMatchesChannel,
  totalPromotionDiscount,
  type PromotionDefinition,
  type PromotionOrderItem,
} from '../../lib/promotionRules'
import { calculateShippingCharge, findShippingAreaRule, SHIPPING_AREA_TYPE_LABELS, type ShippingAreaRule } from '../../lib/shippingAreaRules'

type FloatingLookupOption = { key: string; value: string; secondary?: string }
const NATURAL_LOOKUP_COLLATOR = new Intl.Collator(['th', 'en'], { numeric: true, sensitivity: 'base' })
type FloatingLookupInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'list'> & {
  options: FloatingLookupOption[]
  showAllQueries?: string[]
  minDropdownWidth?: number
}

function FloatingLookupInput({ options, showAllQueries = [], minDropdownWidth = 0, onChange, onFocus, onBlur, disabled, className, ...inputProps }: FloatingLookupInputProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [position, setPosition] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null)

  const syncPosition = () => {
    const input = inputRef.current
    if (!input) return
    const rect = input.getBoundingClientRect()
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setOpen(false)
      setPosition(null)
      return
    }
    const dropdownWidth = Math.min(Math.max(rect.width, minDropdownWidth), window.innerWidth - 24)
    setPosition({ left: Math.max(12, Math.min(rect.left, window.innerWidth - dropdownWidth - 12)), top: rect.bottom + 4, width: dropdownWidth, maxHeight: Math.max(140, Math.min(288, window.innerHeight - rect.bottom - 20)) })
  }

  useEffect(() => {
    if (!open) return
    const handlePositionChange = () => syncPosition()
    window.addEventListener('scroll', handlePositionChange, true)
    window.addEventListener('resize', handlePositionChange)
    return () => {
      window.removeEventListener('scroll', handlePositionChange, true)
      window.removeEventListener('resize', handlePositionChange)
    }
  }, [open])

  const normalized = search.trim().toLowerCase()
  const showAll = normalized !== '' && showAllQueries.some(query => query.toLowerCase().includes(normalized))
  const matches = options.filter(option => showAll || !normalized || option.value.toLowerCase().includes(normalized) || String(option.secondary || '').toLowerCase().includes(normalized)).sort((a, b) => {
    if (normalized && !showAll) {
      const rank = (option: FloatingLookupOption) => {
        const value = option.value.toLowerCase()
        const secondary = String(option.secondary || '').toLowerCase()
        if (value === normalized || secondary === normalized) return 0
        if (value.startsWith(normalized)) return 1
        if (secondary.startsWith(normalized)) return 2
        return 3
      }
      const rankDifference = rank(a) - rank(b)
      if (rankDifference !== 0) return rankDifference
    }
    return NATURAL_LOOKUP_COLLATOR.compare(a.value, b.value)
  }).slice(0, 50)
  const show = (resetSearch = false) => {
    if (disabled) return
    if (resetSearch) setSearch('')
    syncPosition()
    setOpen(true)
  }
  const emitValue = (value: string) => {
    onChange?.({ target: { value }, currentTarget: { value } } as unknown as React.ChangeEvent<HTMLInputElement>)
  }

  return <div className="relative w-full">
    <input {...inputProps} ref={inputRef} disabled={disabled} className={className} onFocus={event => { onFocus?.(event); show(true) }} onChange={event => { setSearch(event.target.value); onChange?.(event); show() }} onBlur={event => { onBlur?.(event); window.setTimeout(() => { setOpen(false); setPosition(null) }, 150) }} autoComplete="off" />
    <button type="button" tabIndex={-1} disabled={disabled} onMouseDown={event => event.preventDefault()} onClick={() => open ? (setOpen(false), setPosition(null)) : show(true)} className="absolute right-0 top-0 h-full w-7 text-slate-500 disabled:text-slate-300">▾</button>
    {open && position && createPortal(<div className="fixed z-[300] overflow-auto rounded-xl border border-slate-200 bg-white py-1 shadow-2xl" style={{ left: position.left, top: position.top, width: position.width, maxHeight: position.maxHeight }}>{matches.length > 0 ? matches.map(option => <button key={option.key} type="button" onMouseDown={event => { event.preventDefault(); emitValue(option.value); setOpen(false); setPosition(null) }} className="block w-full whitespace-nowrap px-3 py-2 text-left hover:bg-blue-50"><span className="block text-sm font-semibold">{option.value}</span>{option.secondary && <span className="block text-xs text-slate-500">{option.secondary}</span>}</button>) : <div className="px-3 py-4 text-center text-sm text-slate-500">ไม่พบข้อมูล</div>}</div>, globalThis.document.body)}
  </div>
}

// Component for uploading slips without immediate verification
function SlipUploadSimple({
  billNo,
  orderId,
  onSlipsUploaded,
  onBindSlipPaths,
  existingSlips = [],
  readOnly = false,
}: {
  billNo?: string | null
  orderId?: string | null
  onSlipsUploaded?: (slipStoragePaths: string[]) => void
  /** หลังอัปโหลดสำเร็จ: ผูก path กับ order ใน DB (ac_verified_slips) เพื่อให้เปิดบิลกลับมาเห็นรูป */
  onBindSlipPaths?: (orderId: string, paths: string[]) => void
  existingSlips?: string[]
  readOnly?: boolean
}) {
  const { user } = useAuthContext()
  const [files, setFiles] = useState<File[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadedSlipPaths, setUploadedSlipPaths] = useState<string[]>(existingSlips)
  const [previewUrls, setPreviewUrls] = useState<string[]>([])
  const [uploadNotice, setUploadNotice] = useState<string | null>(null)
  const [uploadedSlipUrls, setUploadedSlipUrls] = useState<string[]>([])
  /** Modal กรอกเหตุผลลบสลิป (แทน prompt) */
  const [deleteSlipModal, setDeleteSlipModal] = useState<{ open: boolean; index: number | null; storagePath: string | null }>({ open: false, index: null, storagePath: null })
  const [deleteSlipReason, setDeleteSlipReason] = useState('')
  const [deleteSlipSubmitting, setDeleteSlipSubmitting] = useState(false)
  /** Modal แจ้งอัพโหลดสลิปสำเร็จ (แทน alert) */
  const [uploadSuccessModal, setUploadSuccessModal] = useState<{ open: boolean; count: number }>({ open: false, count: 0 })

  // Sync existingSlips when it changes
  useEffect(() => {
    setUploadedSlipPaths(existingSlips)
  }, [existingSlips])

  // Resolve uploaded slip URLs (use signed URLs for private buckets)
  useEffect(() => {
    let isMounted = true
    async function loadUploadedUrls() {
      if (uploadedSlipPaths.length === 0) {
        if (isMounted) setUploadedSlipUrls([])
        return
      }

      const urls = await Promise.all(
        uploadedSlipPaths.map(async (storagePath) => {
          const [bucket, ...pathParts] = storagePath.split('/')
          const filePath = pathParts.join('/')
          const { data, error } = await supabase.storage
            .from(bucket)
            .createSignedUrl(filePath, 3600)

          if (error || !data?.signedUrl) {
            return ''
          }

          return data.signedUrl
        })
      )

      if (isMounted) {
        setUploadedSlipUrls(urls)
      }
    }

    loadUploadedUrls()

    return () => {
      isMounted = false
    }
  }, [uploadedSlipPaths])

  // Cleanup preview URLs when component unmounts or files change
  useEffect(() => {
    return () => {
      previewUrls.forEach(url => URL.revokeObjectURL(url))
    }
  }, [previewUrls])

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files) {
      const selectedFiles = Array.from(e.target.files)
      setFiles(prev => [...prev, ...selectedFiles])
      
      // สร้าง preview URLs
      const newPreviewUrls = selectedFiles.map(file => URL.createObjectURL(file))
      setPreviewUrls(prev => [...prev, ...newPreviewUrls])
    }
    
    // Reset input เพื่อให้สามารถเลือกไฟล์เดิมได้อีกครั้ง
    if (e.target) {
      e.target.value = ''
    }
  }

  async function handleUpload() {
    if (files.length === 0) {
      alert('กรุณาเลือกไฟล์สลิป')
      return
    }

    // ตรวจสอบว่า user authenticated หรือไม่
    if (!user) {
      alert('กรุณาเข้าสู่ระบบก่อนอัพโหลดสลิป')
      return
    }

    // ตรวจสอบ session
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) {
      alert('กรุณาเข้าสู่ระบบก่อนอัพโหลดสลิป')
      return
    }

    // ตรวจสอบว่ามี bill_no หรือไม่
    if (!billNo) {
      setUploadNotice('กรุณาบันทึกออเดอร์เพื่อสร้างเลขบิลก่อนอัพโหลดสลิป')
      return
    }

    setUploadNotice(null)
    setUploading(true)
    try {
      // ตั้งชื่อโฟลเดอร์: slip{billNo}
      const folderName = `slip${billNo}`
      
      // อัปโหลดไฟล์ไปยัง Storage โดยใช้ API function ใหม่
      const storagePaths = await uploadMultipleToStorage(files, 'slip-images', folderName)
      
      console.log('Uploaded storage paths:', storagePaths)

      // อัพเดตรายการสลิปที่อัพโหลดแล้ว (รวมกับรายการเดิม)
      const updatedSlipPaths = [...uploadedSlipPaths, ...storagePaths]
      setUploadedSlipPaths(updatedSlipPaths)
      
      // ผูก path กับ order ใน DB เพื่อเปิดบิลกลับมาเห็นรูป
      if (orderId && onBindSlipPaths && storagePaths.length > 0) {
        onBindSlipPaths(orderId, storagePaths)
      }
      
      // Cleanup preview URLs
      previewUrls.forEach(url => URL.revokeObjectURL(url))
      setPreviewUrls([])
      setFiles([])
      
      if (onSlipsUploaded) {
        onSlipsUploaded(updatedSlipPaths)
      }
      
      setUploadSuccessModal({ open: true, count: storagePaths.length })
    } catch (error: any) {
      console.error('Error uploading slips:', error)
      const msg = error?.message || ''
      const isHtmlInsteadOfJson =
        /Unexpected token\s*'<'|is not valid JSON/i.test(msg)
      const displayMessage = isHtmlInsteadOfJson
        ? 'เซิร์ฟเวอร์ตอบกลับเป็น HTML แทน JSON — กรุณาตรวจสอบ Supabase Dashboard (Storage bucket slip-images, RLS) และตัวแปร VITE_SUPABASE_URL'
        : msg
      alert('เกิดข้อผิดพลาดในการอัพโหลดสลิป: ' + displayMessage)
    } finally {
      setUploading(false)
    }
  }

  function handleRemoveFile(index: number) {
    // Cleanup preview URL
    if (previewUrls[index]) {
      URL.revokeObjectURL(previewUrls[index])
    }
    
    setFiles(files.filter((_, i) => i !== index))
    setPreviewUrls(previewUrls.filter((_, i) => i !== index))
  }

  async function performDeleteSlip(index: number, storagePath: string, deletionReason: string) {
    const pathParts = storagePath.split('/')
    if (pathParts.length < 2) {
      alert('รูปแบบ path ไม่ถูกต้อง: ' + storagePath)
      return
    }
    const bucket = pathParts[0]
    const filePath = pathParts.slice(1).join('/')
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) {
      alert('กรุณาเข้าสู่ระบบก่อนลบไฟล์')
      return
    }
    try {
      const { error: deleteError } = await supabase.storage.from(bucket).remove([filePath])
      if (deleteError) {
        const err = deleteError as { message?: string; statusCode?: number; error?: string }
        let errorMessage = 'เกิดข้อผิดพลาดในการลบไฟล์' + (err.message ? ': ' + err.message : '')
        if (err.statusCode === 403 || err.error === 'permission_denied') {
          errorMessage += '\n\nสาเหตุ: ไม่มีสิทธิ์ลบไฟล์'
        } else if (err.statusCode === 404) {
          // ไปทำ soft delete ต่อ
        } else {
          alert(errorMessage)
          return
        }
      }
      const { error: softDeleteError } = await supabase
        .from('ac_verified_slips')
        .update({
          is_deleted: true,
          deleted_at: new Date().toISOString(),
          deleted_by: session.user.id,
          deletion_reason: deletionReason,
        })
        .eq('slip_storage_path', storagePath)
      if (softDeleteError) {
        alert('ลบไฟล์สำเร็จ แต่บันทึก Soft Delete ไม่สำเร็จ: ' + softDeleteError.message)
      }
      const newSlips = uploadedSlipPaths.filter((_, i) => i !== index)
      setUploadedSlipPaths(newSlips)
      if (onSlipsUploaded) onSlipsUploaded(newSlips)
      setDeleteSlipModal({ open: false, index: null, storagePath: null })
      setDeleteSlipReason('')
    } catch (error: any) {
      alert('เกิดข้อผิดพลาดในการลบไฟล์: ' + (error?.message || String(error)))
    } finally {
      setDeleteSlipSubmitting(false)
    }
  }

  const fileInputRef = React.useRef<HTMLInputElement>(null)

  return (
    <div className="space-y-4">
      {!readOnly && (
        <div>
          <label className="block text-sm font-medium mb-2">
            อัปโหลดสลิปโอน (สามารถเลือกหลายไฟล์)
          </label>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={handleFileSelect}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="w-full px-4 py-3 border-2 border-dashed border-blue-300 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-600 font-medium transition-colors"
          >
            📎 คลิกเพื่อเพิ่มไฟล์สลิป
          </button>
          {files.length > 0 && (
            <p className="text-sm text-gray-600 mt-2">เลือกแล้ว {files.length} ไฟล์</p>
          )}
        </div>
      )}

      {!readOnly && files.length > 0 && (
        <div className="space-y-3">
          <p className="text-sm text-gray-600 font-medium">ไฟล์ที่เลือก ({files.length} ไฟล์):</p>
          
          {/* แสดง preview รูปภาพ */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {files.map((file, index) => {
              const previewUrl = previewUrls[index]
              return (
                <div key={index} className="relative group">
                  {previewUrl ? (
                    <img
                      src={previewUrl}
                      alt={file.name}
                      className="w-full aspect-square object-contain rounded-lg border-2 border-gray-200 bg-gray-50"
                      onError={(e) => {
                        console.error('Error loading preview:', file.name)
                        e.currentTarget.src = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="200" height="200"%3E%3Crect fill="%23ddd" width="200" height="200"/%3E%3Ctext fill="%23999" font-family="sans-serif" font-size="14" x="50%25" y="50%25" text-anchor="middle" dy=".3em"%3Eไม่สามารถโหลดรูปภาพ%3C/text%3E%3C/svg%3E'
                      }}
                    />
                  ) : (
                    <div className="w-full h-32 bg-gray-100 rounded-lg border-2 border-gray-200 flex items-center justify-center">
                      <span className="text-gray-400 text-xs">กำลังโหลด...</span>
                    </div>
                  )}
                  <div className="absolute bottom-0 left-0 right-0 bg-black bg-opacity-50 text-white text-xs p-1 rounded-b-lg truncate">
                    {file.name}
                  </div>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() => handleRemoveFile(index)}
                      className="absolute top-1 right-1 bg-red-500 text-white rounded-full w-6 h-6 flex items-center justify-center text-xs hover:bg-red-600 opacity-0 group-hover:opacity-100 transition-opacity"
                      title="ลบ"
                    >
                      ×
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          
          <button
            type="button"
            onClick={handleUpload}
            disabled={uploading || !billNo}
            className="w-full px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {uploading ? 'กำลังอัพโหลด...' : `อัพโหลดสลิป ${files.length} ไฟล์`}
          </button>
          {uploadNotice && (
            <p className="text-sm text-orange-600 bg-orange-50 border border-orange-200 rounded-lg p-2">
              {uploadNotice}
            </p>
          )}
        </div>
      )}

      {uploadedSlipPaths.length > 0 && (
        <div className="space-y-3">
          <div className="bg-green-50 border border-green-200 rounded-lg p-3">
            <p className="text-green-800 text-sm font-medium">
              อัพโหลดแล้ว {uploadedSlipPaths.length} ไฟล์
            </p>
            <p className="text-green-700 text-xs mt-1">
              สลิปจะถูกตรวจสอบเมื่อกดปุ่ม "บันทึก (ข้อมูลครบ)"
            </p>
          </div>
          
          {/* แสดงรูปภาพที่อัพโหลดแล้ว */}
          <div>
            <p className="text-sm font-medium mb-2 text-gray-700">รูปภาพสลิปที่อัพโหลดแล้ว:</p>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              {uploadedSlipPaths.map((_, index) => {
                const imageUrl = uploadedSlipUrls[index]
                return (
                  <div key={index} className="relative group">
                    {imageUrl ? (
                      <img
                        src={imageUrl}
                        alt={`สลิป ${index + 1}`}
                        className="w-full aspect-square object-contain rounded-lg border-2 border-gray-200 hover:border-blue-400 transition-colors cursor-pointer bg-gray-50"
                        onClick={() => window.open(imageUrl, '_blank')}
                        onError={(e) => {
                          e.currentTarget.src =
                            'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="200" height="200"%3E%3Crect fill="%23ddd" width="200" height="200"/%3E%3Ctext fill="%23999" font-family="sans-serif" font-size="14" x="50%25" y="50%25" text-anchor="middle" dy=".3em"%3Eไม่สามารถโหลดรูปภาพ%3C/text%3E%3C/svg%3E'
                        }}
                      />
                    ) : (
                      <div className="w-full aspect-square bg-gray-100 rounded-lg border-2 border-gray-200 flex items-center justify-center text-xs text-gray-500">
                        กำลังโหลดรูป...
                      </div>
                    )}
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={() => {
                          const storagePath = uploadedSlipPaths[index]
                          if (!storagePath) return
                          setDeleteSlipReason('')
                          setDeleteSlipModal({ open: true, index, storagePath })
                        }}
                        className="absolute top-1 right-1 bg-red-500 text-white rounded-full w-6 h-6 flex items-center justify-center text-xs hover:bg-red-600 opacity-0 group-hover:opacity-100 transition-opacity"
                        title="ลบรูปภาพ"
                      >
                        ×
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {/* Modal กรอกเหตุผลลบสลิป (แทน prompt) */}
      {deleteSlipModal.open && deleteSlipModal.index !== null && deleteSlipModal.storagePath !== null && (
        <Modal
          open
          onClose={() => {
            if (!deleteSlipSubmitting) {
              setDeleteSlipModal({ open: false, index: null, storagePath: null })
              setDeleteSlipReason('')
            }
          }}
          contentClassName="max-w-md w-full"
        >
          <div className="p-6">
            <h3 className="text-lg font-bold text-gray-900 mb-2">เหตุผลในการลบสลิป (บังคับ)</h3>
            <p className="text-sm text-gray-600 mb-3">เช่น: สลิปซ้ำ / สลิปไม่ถูกต้อง / อื่นๆ</p>
            <input
              type="text"
              value={deleteSlipReason}
              onChange={(e) => setDeleteSlipReason(e.target.value)}
              placeholder="กรอกเหตุผล..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 text-gray-900 placeholder-gray-500"
              disabled={deleteSlipSubmitting}
            />
            <div className="flex gap-3 justify-end mt-4">
              <button
                type="button"
                onClick={() => {
                  if (!deleteSlipSubmitting) {
                    setDeleteSlipModal({ open: false, index: null, storagePath: null })
                    setDeleteSlipReason('')
                  }
                }}
                disabled={deleteSlipSubmitting}
                className="px-4 py-2 border border-gray-300 rounded-lg text-gray-700 hover:bg-gray-50 disabled:opacity-50 text-sm font-medium"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                onClick={async () => {
                  const reason = deleteSlipReason.trim()
                  if (!reason) {
                    alert('กรุณากรอกเหตุผลในการลบสลิป ไม่สามารถลบได้หากไม่ระบุเหตุผล')
                    return
                  }
                  setDeleteSlipSubmitting(true)
                  await performDeleteSlip(deleteSlipModal.index!, deleteSlipModal.storagePath!, reason)
                }}
                disabled={deleteSlipSubmitting}
                className="px-4 py-2 bg-red-500 text-white rounded-lg hover:bg-red-600 disabled:opacity-50 text-sm font-medium flex items-center justify-center gap-2"
              >
                {deleteSlipSubmitting ? (
                  <>
                    <span className="animate-spin rounded-full h-4 w-4 border-2 border-white border-t-transparent" />
                    กำลังลบ...
                  </>
                ) : (
                  'ยืนยันลบ'
                )}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Modal แจ้งอัพโหลดสลิปสำเร็จ */}
      <Modal
        open={uploadSuccessModal.open}
        onClose={() => setUploadSuccessModal({ open: false, count: 0 })}
        contentClassName="max-w-md"
        closeOnBackdropClick
      >
        <div className="p-5">
          <p className="text-gray-800">
            อัพโหลดสลิปสำเร็จ {uploadSuccessModal.count} ไฟล์
          </p>
          <div className="mt-4 flex justify-end">
            <button
              type="button"
              onClick={() => setUploadSuccessModal({ open: false, count: 0 })}
              className="px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700"
            >
              ตกลง
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}

export type OrderFormNameLinePayload = {
  item_uid: string
  line_1: string | null
  line_2: string | null
  line_3: string | null
}

export type OrderFormLimitedItemPayload = OrderFormNameLinePayload & {
  ink_color: string | null
  product_type: string | null
  cartoon_pattern: string | null
  font: string | null
  no_name_line: boolean
}

export type OrderFormLimitedEditPayload = {
  channel_order_no: string | null
  tracking_number: string | null
  express_receipt_number: string | null
  shipping: {
    customer_name: string | null
    recipient_name: string | null
    customer_address: string | null
    address_line: string | null
    sub_district: string | null
    district: string | null
    province: string | null
    postal_code: string | null
    mobile_phone: string | null
  }
  lines: OrderFormLimitedItemPayload[]
}

export type OrderFormRef = {
  getNameLinesPayload: () => OrderFormNameLinePayload[]
  getLimitedEditPayload: () => OrderFormLimitedEditPayload
  submitBillEdit: (targetStatus: OrderStatus) => void
}

interface OrderFormProps {
  order?: Order | null
  /** options.switchToTab: 'complete' = หลัง save ให้สลับไปแท็บ "ตรวจสอบไม่ผ่าน" (ใช้เมื่อปฏิเสธโอนเกิน)
   *  options.stayOnCreate: true = อยู่หน้า สร้าง/แก้ไข และ reset form ว่าง เพื่อเปิดบิลต่อได้ทันที */
  onSave: (options?: { switchToTab?: 'complete'; stayOnCreate?: boolean }) => void
  onCancel: () => void
  /** เปิดบิลที่สร้างจากปุ่มเคลม (สร้างบิลเคลมแล้วให้ parent เปิดออเดอร์นั้น) */
  onOpenOrder?: (order: Order) => void
  readOnly?: boolean
  /** โหมดดูอย่างเดียว (จาก ตรวจสอบแล้ว/ยกเลิก): ซ่อนขอเอกสารและปุ่มบันทึก/ยกเลิก แสดงเฉพาะปุ่มกลับ */
  viewOnly?: boolean
  /** จากบัญชี > แก้ไขบิล: แก้ได้เฉพาะข้อมูลผลิตที่กำหนด — บันทึกผ่านปุ่มด้านบนของ BillEditSection */
  billEditScope?: 'full' | 'nameLinesOnly'
}

type ImportedOrderItem = {
  product_id: string | null
  product_name: string
  source_product_code?: string
  quantity: number
  unit_price?: number
  ink_color?: string
  product_type?: string
  cartoon_pattern?: string
  line_pattern?: string
  font?: string
  line_1?: string
  line_2?: string
  line_3?: string
  notes?: string
  file_attachment?: string
  attachment_name?: string
}

type ImportedOrder = {
  bill_no?: string
  channel_code: string
  channel_order_no?: string | null
  customer_name: string
  recipient_name?: string | null
  customer_address: string
  price: number
  shipping_cost: number
  discount: number
  total_amount: number
  payment_method: string | null
  promotion?: string | null
  payment_date?: string | null
  payment_time?: string | null
  items: ImportedOrderItem[]
}



type ClaimDraftRow = {
  key: string
  product_id: string | null
  product_name: string
  quantity: number
  unit_price: number
  ink_color: string | null
  product_type: string | null
  cartoon_pattern: string | null
  line_pattern: string | null
  font: string | null
  line_1: string | null
  line_2: string | null
  line_3: string | null
  no_name_line: boolean
  is_free: boolean
  notes: string | null
  file_attachment: string | null
  attachment_name: string | null
}

/** ร่างเคลม (or_claim_requests สถานะ draft) ที่ส่งมาเปิดใน modal เพื่อแก้ต่อ */
type ClaimDraftRecord = {
  id: string
  ref_order_id: string
  claim_type: string
  supporting_url: string | null
  claim_description: string | null
  proposed_snapshot: { order?: Record<string, unknown>; items?: Record<string, unknown>[] } | null
}

type ClaimRefMeta = { hasPending: boolean; hasDraft: boolean; latestReqBillNo: string | null }
type ClaimRequestMetaRow = {
  ref_order_id: string
  status: string
  created_claim_order_id: string | null
  reviewed_at: string | null
}

/** map รายการจาก proposed_snapshot.items กลับเป็น ClaimDraftRow (เติม key ที่ไม่ได้เก็บใน DB) */
function snapshotItemToClaimDraftRow(item: Record<string, unknown>, idx: number): ClaimDraftRow {
  return {
    key: `cd-draft-${idx}`,
    product_id: item.product_id ? String(item.product_id) : null,
    product_name: String(item.product_name ?? ''),
    quantity: Number(item.quantity) || 1,
    unit_price: Number(item.unit_price) || 0,
    ink_color: item.ink_color != null ? String(item.ink_color) : null,
    product_type: item.product_type != null ? String(item.product_type) : 'ชั้น1',
    cartoon_pattern: item.cartoon_pattern != null ? String(item.cartoon_pattern) : null,
    line_pattern: item.line_pattern != null ? String(item.line_pattern) : null,
    font: item.font != null ? String(item.font) : null,
    line_1: item.line_1 != null ? String(item.line_1) : null,
    line_2: item.line_2 != null ? String(item.line_2) : null,
    line_3: item.line_3 != null ? String(item.line_3) : null,
    no_name_line: !!(item as { no_name_line?: boolean }).no_name_line,
    is_free: !!(item as { is_free?: boolean }).is_free,
    notes: item.notes != null ? String(item.notes) : null,
    file_attachment: item.file_attachment != null ? String(item.file_attachment) : null,
    attachment_name: item.attachment_name != null ? String(item.attachment_name) : null,
  }
}

type ProductStockSnapshot = {
  on_hand: number
  reserved: number
  safety_stock: number
  available_to_sell: number
}

/** ช่องทางที่บล็อกที่อยู่ลูกค้า (SHOP PICKUP=SHOPP บล็อกที่อยู่ ปิดเลขพัสดุ; SHOP SHIPPING=SHOP แสดงที่อยู่+ชื่อช่องทาง ปิดเลขพัสดุ) */
const CHANNELS_BLOCK_ADDRESS = ['SPTR', 'FSPTR', 'TTTR', 'LZTR']
/** ช่องทางที่แยก "ชื่อลูกค้า/ผู้รับ" (recipient_name) ออกจาก "ชื่อช่องทาง" (customer_name) */
const CHANNELS_SHOW_CHANNEL_NAME = ['FBTR', 'PUMP', 'OATR', 'SHOP', 'SHOPP', 'INFU', 'PN', 'WY']
/** ช่องทางที่เปิดให้กรอกเลขพัสดุ (SHOP PICKUP ปิด) */
const CHANNELS_ENABLE_TRACKING = ['SPTR', 'FSPTR', 'TTTR', 'LZTR']
/** ช่องทางที่ให้กรอกราคาเอง (ล็อคราคา/หน่วย ใช้ราคาที่ข้อมูลชำระเงินแทน) */
// WY bill totals come from its export and must not be rebuilt from configured
// product-channel prices when the imported order is opened for editing.
const CHANNELS_MANUAL_PRICE = ['SPTR', 'FSPTR', 'TTTR', 'LZTR', 'WY']
const CHANNEL_PRICE_PAGE_SIZE = 1000
/** ช่องทางที่แสดงฟิลด์ "เลขคำสั่งซื้อ" */
const CHANNELS_SHOW_ORDER_NO = ['SPTR', 'FSPTR', 'TTTR', 'LZTR', 'PGTR', 'WY']
/** ช่องทางที่เมื่อบันทึก "ข้อมูลครบ" ให้เคลื่อนสถานะไปที่ "ตรวจสอบแล้ว" โดยตรง (ไม่ต้องรอตรวจสลิป) */
const CHANNELS_COMPLETE_TO_VERIFIED = ['SPTR', 'FSPTR', 'TTTR', 'LZTR', 'SHOPP', 'OFFICE', 'WY']
/** ช่องทางที่เปิดปุ่มอัพโหลดสลิป (นอกจากช่องทางที่อยู่ใน bank_settings_channels) */
const CHANNELS_SHOW_SLIP_UPLOAD = ['SHOPP', 'SHOP']
/** ช่องทาง OFFICE — ไม่ต้องกรอก: ชื่อ, ที่อยู่, เลขพัสดุ, ชื่อช่องทาง, โปรโมชั่น, สลิป */
const CHANNELS_SKIP_CUSTOMER_FIELDS = ['OFFICE']
/** ช่องทางที่ "ไม่ต้อง" ผูกบัญชีธนาคาร (Marketplace เก็บเงินแทน + OFFICE ภายใน) —
 *  ช่องทางอื่นที่ชำระโดย "โอน" ต้องผูกบัญชี active ก่อน จึงจะเปิดบิลได้ (ไม่งั้นตรวจ EasySlip ไม่ได้) */
const CHANNELS_NO_BANK_ACCOUNT_REQUIRED = ['SPTR', 'FSPTR', 'TTTR', 'LZTR', 'OFFICE']

/** แมปสีหมึกพลาสติก → ชื่อสินค้าหมึกแฟลชพลาสติกที่แถม (จับคู่ด้วยชื่อ เพราะรหัสสินค้าอาจถูกล้าง/เปลี่ยนใหม่ได้) */
const PLASTIC_INK_BONUS_MAP: Record<string, { product_name: string }> = {
  'พลาสติกดำ': { product_name: 'หมึกแฟลชพลาสติก 5 ml. (ดำ)' },
  'พลาสติกเขียว': { product_name: 'หมึกแฟลชพลาสติก 5 ml. (เขียว)' },
  'พลาสติกแดง': { product_name: 'หมึกแฟลชพลาสติก 5 ml. (แดง)' },
  'พลาสติกน้ำเงิน': { product_name: 'หมึกแฟลชพลาสติก 5 ml. (น้ำเงิน)' },
}

const PLASTIC_INK_BONUS_NAMES = new Set(
  Object.values(PLASTIC_INK_BONUS_MAP).map((bonus) => bonus.product_name),
)

function isPlasticInkAutoGiftItem(item: Partial<OrderItem>, products: Product[]): boolean {
  if (!item.is_free) return false
  const product = products.find((candidate) => String(candidate.id) === String(item.product_id || ''))
  return PLASTIC_INK_BONUS_NAMES.has(String(product?.product_name || item.product_name || '').trim())
}

const OrderForm = forwardRef<OrderFormRef, OrderFormProps>(function OrderForm(
  { order, onSave, onCancel, onOpenOrder, readOnly = false, viewOnly = false, billEditScope = 'full' },
  ref,
) {
  const { user } = useAuthContext()
  const formElementRef = useRef<HTMLFormElement>(null)
  const billEditTargetStatusRef = useRef<OrderStatus | null>(null)
  readOnly = readOnly || isMarketplaceReviewLocked(order)
  viewOnly = viewOnly || isMarketplaceReviewLocked(order)
  const marketplaceOrderNumberLocked = isMarketplaceImportedFieldLocked(order, 'channel_order_no')
  const marketplaceQuantityLocked = isMarketplaceImportedFieldLocked(order, 'quantity')
  const marketplaceCorrectionMode = !!order?.source_marketplace_order_id && order.status === 'ลงข้อมูลผิด'
  const marketplaceOriginalItems = useRef<Partial<OrderItem>[]>([])
  const nameLinesOnlyMode = billEditScope === 'nameLinesOnly'
  const [loading, setLoading] = useState(false)
  const [products, setProducts] = useState<Product[]>([])
  const [productStockMap, setProductStockMap] = useState<Record<string, ProductStockSnapshot>>({})
  const [productChannelPriceMap, setProductChannelPriceMap] = useState<Record<string, number>>({})
  const [cartoonPatterns, setCartoonPatterns] = useState<CartoonPattern[]>([])
  const [channels, setChannels] = useState<{ channel_code: string; channel_name: string; default_carrier?: string | null }[]>([])
  /** metadata ช่องทางจาก migration 280 (โหลดแยกแบบ fail-safe — ถ้า migration ยังไม่รันจะว่าง แล้ว fallback พฤติกรรมเดิม) */
  const [channelMeta, setChannelMeta] = useState<Record<string, { is_active: boolean; receive_transfer: boolean; is_self_pickup: boolean; roles: string[] }>>({})
  const [channelOrderNoPrefixMap, setChannelOrderNoPrefixMap] = useState<Record<string, string[]>>({})
  const [promotions, setPromotions] = useState<PromotionDefinition[]>([])
  const [selectedPromotionIds, setSelectedPromotionIds] = useState<string[]>([])
  const [legacyPromotionToRestore, setLegacyPromotionToRestore] = useState<string | null>(null)
  const [promotionApplicationCounts, setPromotionApplicationCounts] = useState<Record<string, number>>({})
  const [shippingFeeSettings, setShippingFeeSettings] = useState({ auto_calculate_enabled: false, charge_promotion_orders: true, special_area_enabled: false })
  const [shippingFeeRanges, setShippingFeeRanges] = useState<Array<{ min_amount: number; max_amount: number | null; shipping_fee: number }>>([])
  const [shippingAreaRules, setShippingAreaRules] = useState<ShippingAreaRule[]>([])
  const [inkTypes, setInkTypes] = useState<{ id: number; ink_name: string }[]>([])
  const [fonts, setFonts] = useState<{ font_code: string; font_name: string }[]>([])
  const [items, setItems] = useState<Partial<OrderItem>[]>([])
  const [showTaxInvoice, setShowTaxInvoice] = useState(false)
  const [withholdingRequested, setWithholdingRequested] = useState(false)
  const [taxRequestLocked, setTaxRequestLocked] = useState(false)
  useEffect(() => {
    let live = true
    setTaxRequestLocked(!!order)
    if (!order?.id) return
    supabase.from('ac_verified_slips').select('id').eq('order_id',order.id).eq('validation_status','passed').or('is_deleted.is.null,is_deleted.eq.false').limit(1).then(({data,error}) => { if(live) setTaxRequestLocked(!!error || !!data?.length) })
    return () => { live=false }
  },[order?.id])
  const [productSearchTerm, setProductSearchTerm] = useState<{ [key: number]: string }>({})
  const [patternSearchTerm, setPatternSearchTerm] = useState<{ [key: number]: string }>({})
  const [fontSearchTerm, setFontSearchTerm] = useState<{ [key: number]: string }>({})
  const [priceInput, setPriceInput] = useState<string | null>(null)
  const [shippingInput, setShippingInput] = useState<string | null>(null)
  const [discountType, setDiscountType] = useState<'baht' | 'percent'>('baht')
  const [uploadedSlipPaths, setUploadedSlipPaths] = useState<string[]>([])
  const [bankSettings, setBankSettings] = useState<BankSetting[]>([])
  /** ช่องทางที่อยู่ใน bank_settings_channels (ต้องอัพโหลดสลิปเมื่อชำระโอน) */
  const [channelCodesWithSlipVerification, setChannelCodesWithSlipVerification] = useState<Set<string>>(new Set())
  const isCurrentBillSelfPickup = (channelCode: string | null | undefined = formData.channel_code) =>
    resolveBillFulfillmentMethod(order?.fulfillment_method, channelCode, order?.channel_code, channelMeta) === 'self_pickup'
  const isCustomerAddressDisabled = (channelCode: string | null | undefined = formData.channel_code) =>
    (CHANNELS_BLOCK_ADDRESS.includes(String(channelCode || '').trim().toUpperCase()) && !(order?.converted_from_self_pickup_at && order?.fulfillment_method === 'shipping'))
    || isCurrentBillSelfPickup(channelCode)
  const shouldShowChannelName = (channelCode: string | null | undefined = formData.channel_code) =>
    CHANNELS_SHOW_CHANNEL_NAME.includes(String(channelCode || '').trim().toUpperCase())
    || isCurrentBillSelfPickup(channelCode)
  const [creatingBill, setCreatingBill] = useState(false)
  const [verificationModal, setVerificationModal] = useState<{
    type: VerificationResultType
    accountMatch: boolean | null
    bankCodeMatch: boolean | null
    amountStatus: AmountStatus
    orderAmount: number
    totalAmount: number
    overpayAmount?: number
    errors: string[]
    validationErrors: string[]
    statusMessage: string
    orderId?: string
  } | null>(null)
  const [confirmingOverpay, setConfirmingOverpay] = useState(false)
  /** Popup ยกเลิกบิลแบบยืนยันข้อความสองชั้น */
  const [cancelOrderModalOpen, setCancelOrderModalOpen] = useState(false)
  /** Modal แจ้งเตือนทั่วไป (แทน alert เช่น กรุณาอัพโหลดสลิปโอนเงิน) */
  const [discountCheck, setDiscountCheck] = useState<DiscountCheck | null>(null)
  const [discountCheckError, setDiscountCheckError] = useState('')
  const [discountRequestOpen, setDiscountRequestOpen] = useState(false)
  const [discountReason, setDiscountReason] = useState('')
  const [messageModal, setMessageModal] = useState<{ open: boolean; title: string; message: string }>({
    open: false,
    title: '',
    message: '',
  })
  /** ยืนยันเปิดบิลต่อ เมื่อปุ่มออกแบบกับลิงก์ไฟล์แนบไม่สอดคล้องกัน */
  const [designAttachmentConfirm, setDesignAttachmentConfirm] = useState<{
    title: string
    message: string
    itemsToSave: Partial<OrderItem>[]
  } | null>(null)
  const [importModalOpen, setImportModalOpen] = useState(false)
  const [importMode, setImportMode] = useState<'standard-pgtr' | 'wy'>('standard-pgtr')
  const [importFile, setImportFile] = useState<File | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [importSummary, setImportSummary] = useState<string | null>(null)
  /** Modal เลขบิลจากไฟล์ซ้ำกับในระบบ (WY / PGTR) */
  const [importDuplicateModal, setImportDuplicateModal] = useState<{
    open: boolean
    entries: { customerName: string; channelCode: string; billNo: string }[]
  }>({ open: false, entries: [] })
  const [wyFile, setWyFile] = useState<File | null>(null)
  const [wyStatus, setWyStatus] = useState('')
  /** Modal เคลม: step 1 เลือกบิลอ้างอิง, step 2 เลือกหัวข้อเคลม, step 3 แก้รายการแล้วส่งอนุมัติ */
  const [claimModalOpen, setClaimModalOpen] = useState(false)
  const [claimStep, setClaimStep] = useState<1 | 2 | 3>(1)
  const [claimOrders, setClaimOrders] = useState<Order[]>([])
  const [claimOrdersLoading, setClaimOrdersLoading] = useState(false)
  const [claimFilterSearch, setClaimFilterSearch] = useState('')
  const [claimSearchResults, setClaimSearchResults] = useState<Order[] | null>(null)
  const [claimSearchLoading, setClaimSearchLoading] = useState(false)
  const undoStackRef = useRef<Array<{ formData: typeof formData; items: Partial<OrderItem>[] }>>([])
  const undoingRef = useRef(false)
  const [claimFilterChannel, setClaimFilterChannel] = useState('')
  const [selectedClaimRefOrder, setSelectedClaimRefOrder] = useState<Order | null>(null)
  const [claimTypes, setClaimTypes] = useState<{ code: string; name: string }[]>([])
  const [selectedClaimType, setSelectedClaimType] = useState('')
  const [claimSupportingUrl, setClaimSupportingUrl] = useState('')
  const [claimDescription, setClaimDescription] = useState('')
  const [claimConfirmSubmitting, setClaimConfirmSubmitting] = useState(false)
  const [claimDraftItems, setClaimDraftItems] = useState<ClaimDraftRow[]>([])
  /** id ของร่างเคลมที่กำลังแก้ไข (null = สร้างใหม่) — ใช้ update ทับตอนบันทึกร่าง/ส่งอนุมัติ */
  const [editingClaimDraftId, setEditingClaimDraftId] = useState<string | null>(null)
  const [claimDraftSaving, setClaimDraftSaving] = useState(false)
  /** ร่างที่รอโหลดเข้า modal (ตั้งก่อนเปิด modal แล้วให้ effect เปิด modal นำมา apply) */
  const pendingClaimDraftRef = useRef<ClaimDraftRecord | null>(null)
  /** ค่าขนส่งของบิลเคลม (ตั้งต้นจากบิลเก่า แก้ไขได้) */
  const [claimShippingCost, setClaimShippingCost] = useState(0)
  const [claimDraftLoading, setClaimDraftLoading] = useState(false)
  /** บิลจัดส่ง: มีคำขอรออนุมัติ / มีร่างเคลม / บิล REQ ล่าสุดหลังอนุมัติ (แสดงแทนเลขบิลเดิม + เคลมซ้ำ) */
  const [claimRefMetaByOrderId, setClaimRefMetaByOrderId] = useState<
    Record<string, ClaimRefMeta>
  >({})
  const claimOrderCandidates = useMemo(() => {
    const unique = new Map<string, Order>()
    for (const order of [...(claimSearchResults || []), ...claimOrders]) unique.set(order.id, order)
    return [...unique.values()]
  }, [claimOrders, claimSearchResults])
  /** เมื่อออเดอร์สถานะ "ลงข้อมูลผิด": ฟิลด์ระดับบิลที่ติ๊กผิดจาก review (แสดงกรอบแดง) */
  const [reviewErrorFields, setReviewErrorFields] = useState<Record<string, boolean> | null>(null)
  /** ฟิลด์ระดับรายการที่ผิดต่อ index (error_fields.items) — ถ้ามีใช้แยกรายการ ไม่ใช่ทั้งบิล */
  const [reviewErrorFieldsBySourceIndex, setReviewErrorFieldsByItem] = useState<Record<number, Record<string, boolean>> | null>(null)
  const [reviewItemIds, setReviewItemIds] = useState<string[] | null>(null)
  const reviewErrorFieldsByItem = useMemo(() => {
    if (!marketplaceCorrectionMode || !reviewItemIds) return reviewErrorFieldsBySourceIndex
    const result: Record<number, Record<string, boolean>> = {}
    items.forEach((item, index) => {
      const sourceIndex = reviewItemIds.indexOf(String(item.id))
      if (sourceIndex >= 0 && reviewErrorFieldsBySourceIndex?.[sourceIndex]) result[index] = reviewErrorFieldsBySourceIndex[sourceIndex]
    })
    return result
  }, [items, marketplaceCorrectionMode, reviewItemIds, reviewErrorFieldsBySourceIndex])
  function itemCorrectionLocked(index: number, key: string) {
    return marketplaceCorrectionMode && !canCorrectMarketplaceItem(key, reviewErrorFieldsByItem?.[index], reviewErrorFields)
  }
  /** หมายเหตุจาก review (ลงข้อมูลผิด) */
  const [reviewRemarks, setReviewRemarks] = useState<string | null>(null)
  /** ตั้งค่าฟิลด์ที่อนุญาตให้กรอกต่อหมวดหมู่สินค้า */
  const [categoryFieldSettings, setCategoryFieldSettings] = useState<Record<string, Record<string, boolean>>>({})
  /** หมวดที่เปิดใช้ในการขาย (pr_category_field_settings.is_active_for_sales) — ไม่มี key = เปิด */
  const [categorySalesActive, setCategorySalesActive] = useState<Record<string, boolean>>({})
  /** Override ตั้งค่าฟิลด์ระดับสินค้า ('required' = เปิดและบังคับกรอก) */
  const [productFieldOverrides, setProductFieldOverrides] = useState<Record<string, Record<string, boolean | null | 'required'>>>({})
  /** index ของแถวที่ช่องหมายเหตุกำลังโฟกัส (แสดงกล่องใหญ่); null = ปกติ */
  const [notesFocusedIndex, setNotesFocusedIndex] = useState<number | null>(null)
  /** index ของแถวที่ช่องไฟล์แนบกำลังโฟกัส (แสดงกล่องใหญ่); null = ปกติ */
  const [fileAttachmentFocusedIndex, setFileAttachmentFocusedIndex] = useState<number | null>(null)
  /** ref ช่องวันที่ เวลา นัดรับ (SHOP PICKUP) — คลิกที่ไหนของช่องก็เปิด picker ได้ */
  const scheduledPickupInputRef = useRef<HTMLInputElement>(null)
  /** PUMP: true = คิว Confirm งานใหม่ (ต้องออกแบบ), false = คิว ไม่ต้องออกแบบ เมื่อถึงสถานะตรวจสอบแล้ว */
  const [requiresConfirmDesign, setRequiresConfirmDesign] = useState(false)

  /** ป้องกันวาง (Ctrl+V) ซ้ำในช่องบรรทัด 1-3: คัดลอก 1 ครั้ง วางได้ช่องละ 1 ครั้ง (คนละช่องวางได้) */
  const linePastedFieldsRef = useRef<Set<string>>(new Set())
  const lastLinePasteTextRef = useRef('')
  useEffect(() => {
    // คัดลอก/ตัดครั้งใหม่ในแอพ หรือสลับหน้าต่างไปคัดลอกจากที่อื่น → ทุกช่องกลับมาวางได้อีกครั้ง
    const resetLinePasteGuard = () => {
      linePastedFieldsRef.current = new Set()
    }
    document.addEventListener('copy', resetLinePasteGuard)
    document.addEventListener('cut', resetLinePasteGuard)
    window.addEventListener('focus', resetLinePasteGuard)
    return () => {
      document.removeEventListener('copy', resetLinePasteGuard)
      document.removeEventListener('cut', resetLinePasteGuard)
      window.removeEventListener('focus', resetLinePasteGuard)
    }
  }, [])

  /** คืน true = ต้องบล็อคการวางแบบเงียบๆ (ช่องนี้เพิ่งวางข้อความเดิมไปแล้ว ต้องคัดลอกใหม่ก่อน) */
  function checkDuplicateLinePaste(text: string, fieldKey: string): boolean {
    if (text !== lastLinePasteTextRef.current) {
      // ข้อความใหม่ในคลิปบอร์ด → เริ่มนับสิทธิ์การวางใหม่ทุกช่อง
      lastLinePasteTextRef.current = text
      linePastedFieldsRef.current = new Set()
    }
    if (linePastedFieldsRef.current.has(fieldKey)) return true
    linePastedFieldsRef.current.add(fieldKey)
    return false
  }

  const [formData, setFormData] = useState({
    channel_code: '',
    customer_name: '',
    customer_address: '',
    channel_order_no: '',
    recipient_name: '',
    scheduled_pickup_at: '',
    address_line: '',
    sub_district: '',
    district: '',
    province: '',
    postal_code: '',
    mobile_phone: '',
    tracking_number: '',
    express_receipt_number: '',
    price: 0,
    shipping_cost: 0,
    discount: 0,
    total_amount: 0,
    payment_method: 'โอน',
    promotion: '',
    payment_date: '',
    payment_time: '',
  })
  const [taxInvoiceData, setTaxInvoiceData] = useState<TaxInvoiceFieldsValue & { items_note: string }>({
    company_name: '',
    address: '',
    tax_address: emptyTaxAddress(),
    tax_id: '',
    items_note: '',
  })
  const [autoFillAddressLoading, setAutoFillAddressLoading] = useState(false)
  /** เบอร์โทรที่ parse ได้หลายเบอร์ (จาก Auto fill) — แสดง dropdown ให้เลือก */
  const [mobilePhoneCandidates, setMobilePhoneCandidates] = useState<string[]>([])
  /** รายการแขวง/ตำบล + เขต (จาก Auto fill) — แสดง dropdown แขวง/เขต */
  const [subDistrictOptions, setSubDistrictOptions] = useState<SubDistrictOption[]>([])
  /** แสดง Modal แทน alert เมื่อยังไม่ได้เลือกสินค้าจาก dropdown */
  const [productSelectAlertOpen, setProductSelectAlertOpen] = useState(false)

  /** แยกที่อยู่อัตโนมัติ — addressText ใช้ตอนเรียกจาก onPaste (state ยังไม่อัปเดต), ไม่ส่ง = ใช้ค่าในช่องปัจจุบัน */
  async function handleAutoFillAddress(addressText?: string) {
    setAutoFillAddressLoading(true)
    try {
      const rawAddress = String(addressText ?? formData.customer_address ?? '').trim()
      const parsed = await parseAddressText(rawAddress, supabase)
      setMobilePhoneCandidates(parsed.mobilePhoneCandidates ?? [])
      setSubDistrictOptions(parsed.subDistrictOptions ?? [])
      const channelCode = formData.channel_code
      const updates: Partial<typeof formData> = {
        address_line: parsed.addressLine,
        sub_district: parsed.subDistrict,
        district: parsed.district,
        province: parsed.province,
        postal_code: parsed.postalCode,
        mobile_phone: parsed.mobilePhone,
      }
      if (parsed.recipientName?.trim()) {
        if (CHANNELS_SHOW_CHANNEL_NAME.includes(channelCode)) {
          updates.recipient_name = parsed.recipientName.trim()
        } else if (CHANNELS_SHOW_ORDER_NO.includes(channelCode)) {
          updates.customer_name = parsed.recipientName.trim()
        }
      }
      setFormData(prev => ({ ...prev, ...updates }))
    } finally {
      setAutoFillAddressLoading(false)
    }
  }

  /** โหลด path สลิป: ถ้ามี orderId โหลดจาก ac_verified_slips (ผูกกับออเดอร์) ก่อน; ไม่มีหรือว่างจึง list โฟลเดอร์ */
  async function loadSlipImages(billNo: string, orderId?: string): Promise<string[]> {
    try {
      if (orderId) {
        const { data: rows, error: dbError } = await supabase
          .from('ac_verified_slips')
          .select('slip_storage_path')
          .eq('order_id', orderId)
          .eq('is_deleted', false)
          .order('created_at', { ascending: true })
        if (!dbError && rows && rows.length > 0) {
          const paths = (rows as { slip_storage_path?: string | null }[])
            .map(r => r.slip_storage_path)
            .filter((p): p is string => Boolean(p))
          setUploadedSlipPaths(paths)
          return paths
        }
      }

      const folderName = `slip${billNo}`
      const { data: files, error } = await supabase.storage
        .from('slip-images')
        .list(folderName, { limit: 100 })

      if (error) {
        console.error('Error loading slip images:', error)
        setUploadedSlipPaths([])
        return []
      }

      if (!files || files.length === 0) {
        setUploadedSlipPaths([])
        return []
      }

      let storagePaths = files
        .filter(file => file.name && !file.name.endsWith('/'))
        .map(file => `slip-images/${folderName}/${file.name}`)
        .sort()

      if (orderId) {
        const { data: deletedRows } = await supabase
          .from('ac_verified_slips')
          .select('slip_storage_path')
          .eq('order_id', orderId)
          .eq('is_deleted', true)
        const deletedPaths = new Set(
          (deletedRows || []).map((r: { slip_storage_path?: string | null }) => r.slip_storage_path).filter(Boolean) as string[]
        )
        storagePaths = storagePaths.filter(p => !deletedPaths.has(p))
      }

      setUploadedSlipPaths(storagePaths)
      return storagePaths
    } catch (error) {
      console.error('Error loading slip images:', error)
      setUploadedSlipPaths([])
      return []
    }
  }

  async function loadBankSettings() {
    try {
      const { data, error } = await supabase
        .from('bank_settings')
        .select('*')
        .eq('is_active', true)
        .order('created_at', { ascending: false })

      if (error) throw error
      const banks = data || []
      setBankSettings(banks)

      if (banks.length === 0) {
        setChannelCodesWithSlipVerification(new Set())
        return
      }
      const bankIds = banks.map((b: { id: string }) => b.id)
      const { data: bscData, error: bscError } = await supabase
        .from('bank_settings_channels')
        .select('channel_code')
        .in('bank_setting_id', bankIds)
      if (bscError) {
        setChannelCodesWithSlipVerification(new Set())
        return
      }
      const codes = new Set((bscData || []).map((r: { channel_code: string }) => r.channel_code).filter(Boolean))
      setChannelCodesWithSlipVerification(codes)
    } catch (error) {
      console.error('Error loading bank settings:', error)
    }
  }

  /** โหลด metadata ช่องทาง (receive_transfer / is_active / role ที่มองเห็น) แบบ fail-safe
   *  ถ้า migration 280 ยังไม่รัน (คอลัมน์/ตารางไม่มี) จะปล่อยว่าง แล้ว fallback เป็นพฤติกรรมเดิม */
  async function loadChannelMeta() {
    try {
      const { data, error } = await supabase
        .from('channels')
        .select('channel_code, is_active, receive_transfer, is_self_pickup, channel_role_visibility(role)')
      if (error) throw error
      const map: Record<string, { is_active: boolean; receive_transfer: boolean; is_self_pickup: boolean; roles: string[] }> = {}
      for (const c of (data || []) as any[]) {
        map[c.channel_code] = {
          is_active: c.is_active !== false,
          receive_transfer: c.receive_transfer !== false,
          is_self_pickup: c.is_self_pickup === true,
          roles: Array.isArray(c.channel_role_visibility)
            ? c.channel_role_visibility.map((r: any) => r.role).filter(Boolean)
            : [],
        }
      }
      setChannelMeta(map)
    } catch (error) {
      // migration ยังไม่รัน — ใช้พฤติกรรมเดิม (hardcoded) แทน
      console.warn('[OrderForm] channel metadata unavailable (migration 280 not applied?):', error)
      setChannelMeta({})
    }
  }

  useEffect(() => {
    loadInitialData()
    loadBankSettings()
    loadChannelMeta()
    loadShippingFeeRules()
    async function loadOrderData() {
      setLegacyPromotionToRestore(null)
      if (order) {
        setSelectedPromotionIds([])
        setPromotionApplicationCounts({})
        const bd = order.billing_details as { address_line?: string; sub_district?: string; district?: string; province?: string; postal_code?: string; mobile_phone?: string } | undefined
        const hasAddressParts = bd?.address_line != null || bd?.sub_district != null || bd?.province != null || bd?.postal_code != null
        const customerAddress = order.customer_address || (hasAddressParts
          ? [bd?.address_line, bd?.sub_district, bd?.district, bd?.province, bd?.postal_code].filter(Boolean).join(' ')
          : '')
        const orderAny = order as { channel_order_no?: string | null; recipient_name?: string | null; scheduled_pickup_at?: string | null }
        const sp = orderAny.scheduled_pickup_at
        const scheduledPickupLocal = sp ? (() => {
          const d = new Date(sp)
          if (isNaN(d.getTime())) return ''
          const y = d.getFullYear()
          const m = String(d.getMonth() + 1).padStart(2, '0')
          const day = String(d.getDate()).padStart(2, '0')
          const h = String(d.getHours()).padStart(2, '0')
          const min = String(d.getMinutes()).padStart(2, '0')
          return `${y}-${m}-${day}T${h}:${min}`
        })() : ''
        setFormData({
          channel_code: order.channel_code,
          customer_name: order.customer_name,
          customer_address: customerAddress,
          channel_order_no: orderAny.channel_order_no ?? '',
          recipient_name: orderAny.recipient_name ?? '',
          scheduled_pickup_at: scheduledPickupLocal,
          address_line: bd?.address_line ?? '',
          sub_district: bd?.sub_district ?? '',
          district: bd?.district ?? '',
          province: bd?.province ?? '',
          postal_code: bd?.postal_code ?? '',
          mobile_phone: bd?.mobile_phone ?? '',
          tracking_number: (order as { tracking_number?: string }).tracking_number || '',
          express_receipt_number: (order as { express_receipt_number?: string }).express_receipt_number || '',
          price: order.price,
          shipping_cost: order.shipping_cost,
          discount: order.discount,
          total_amount: order.total_amount,
          payment_method: order.payment_method || 'โอน',
          promotion: order.promotion || '',
          payment_date: order.payment_date || '',
          payment_time: order.payment_time || '',
        })
        const { data: linkedPromotions, error: linkedPromotionsError } = await supabase
          .from('or_order_promotions')
          .select('promotion_id, application_count')
          .eq('order_id', order.id)
        if (!linkedPromotionsError && linkedPromotions) {
          setSelectedPromotionIds(linkedPromotions.map((row: { promotion_id: string; application_count: number }) => row.promotion_id))
          setPromotionApplicationCounts(Object.fromEntries(linkedPromotions.map((row: { promotion_id: string; application_count: number }) => [row.promotion_id, Math.max(1, Math.floor(Number(row.application_count) || 1))])))
        }
        if (linkedPromotionsError || !linkedPromotions?.length) {
          setLegacyPromotionToRestore(order.promotion || null)
        }
        {
          const oc = ((order as Order).channel_code ?? '').trim()
          setRequiresConfirmDesign(
            oc === 'PUMP'
              ? (order as Order).requires_confirm_design !== false
              : (order as Order).requires_confirm_design === true,
          )
        }

        let orderItems = order.order_items || []
        if (orderItems.length === 0 && order.id) {
          const { data: itemsData, error } = await supabase
            .from('or_order_items')
            .select('*')
            .eq('order_id', order.id)
            .order('created_at', { ascending: true })

          if (error) {
            console.error('Error loading order items:', error)
          } else if (itemsData) {
            orderItems = itemsData
          }
        }

        if (orderItems && orderItems.length > 0) {
          const loadedItems = sortOrderItemsForEditing(orderItems).map(item => ({ ...item }))
          marketplaceOriginalItems.current = loadedItems.map((item) => ({ ...item }))
          setItems(loadedItems)
          const searchTerms: { [key: number]: string } = {}
          loadedItems.forEach((item, idx) => {
            if (item.product_name) {
              searchTerms[idx] = item.product_name
            }
          })
          setProductSearchTerm(searchTerms)
        } else {
          setItems([{ product_type: 'ชั้น1', quantity: 1 }])
        }

        if (order.billing_details) {
          const bd = order.billing_details
          setShowTaxInvoice(bd.request_tax_invoice || false)
          setWithholdingRequested(bd.withholding_requested === true)
          if (bd.request_tax_invoice) {
            setTaxInvoiceData({
              company_name: bd.tax_customer_name || '',
              address: bd.tax_customer_address || '',
              tax_id: bd.tax_id || '',
              branch: bd.tax_branch || '00000',
              tax_address: bd.tax_address || (bd.tax_customer_address ? undefined : emptyTaxAddress()),
              items_note: '',
            })
          }
        }

        if (order.bill_no) {
          await loadSlipImages(order.bill_no, order.id)
        } else {
          setUploadedSlipPaths([])
        }
      } else {
        setSelectedPromotionIds([])
        setPromotionApplicationCounts({})
        setItems([{ product_type: 'ชั้น1', quantity: 1 }])
        setUploadedSlipPaths([])
        setRequiresConfirmDesign(false)
      }
    }
    loadOrderData()
  }, [order])

  // Restore legacy TEXT names once, after linked selections have loaded.
  // An empty selection after user removal must never trigger restoration.
  useEffect(() => {
    if (!legacyPromotionToRestore || promotions.length === 0) return
    const names = legacyPromotionToRestore.split(',').map((name) => name.trim()).filter(Boolean)
    const matched = promotions.filter((promotion) => names.includes(promotion.name)).map((promotion) => promotion.id)
    if (matched.length) {
      setSelectedPromotionIds(matched)
      setPromotionApplicationCounts(Object.fromEntries(matched.map((id) => [id, 1])))
    }
    setLegacyPromotionToRestore(null)
  }, [legacyPromotionToRestore, promotions])

  // โหลด review (error_fields + rejection_reason) เมื่อออเดอร์สถานะ "ลงข้อมูลผิด"
  useEffect(() => {
    if (!order?.id || order?.status !== 'ลงข้อมูลผิด') {
      setReviewErrorFields(null)
      setReviewErrorFieldsByItem(null)
      setReviewRemarks(null)
      return
    }
    let cancelled = false
    setReviewErrorFields(null)
    setReviewErrorFieldsByItem(null)
    setReviewItemIds(null)
    ;(async () => {
      const { data, error } = await supabase
        .from('or_order_reviews')
        .select('error_fields, rejection_reason')
        .eq('order_id', order.id)
        .eq('status', 'rejected')
        .order('reviewed_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (cancelled) return
      if (error) {
        console.error('Error loading order review:', error)
        setReviewErrorFields(null)
        setReviewErrorFieldsByItem(null)
        setReviewRemarks(null)
        return
      }
      const raw = data?.error_fields as Record<string, unknown> | null
      setReviewRemarks(data?.rejection_reason ?? null)
      if (!raw || typeof raw !== 'object') {
        setReviewErrorFields(null)
        setReviewErrorFieldsByItem(null)
        return
      }
      setReviewItemIds(Array.isArray(raw.item_ids) ? raw.item_ids.map(String) : null)
      const itemsArr = raw.items
      if (Array.isArray(itemsArr)) {
        const orderLevel: Record<string, boolean> = {}
        const orderKeys = ['channel_name', 'customer_name', 'address', 'channel_order_no', 'tracking_number', 'express_receipt_number', 'unit_price']
        orderKeys.forEach((k) => {
          if (raw[k] === true) orderLevel[k] = true
        })
        setReviewErrorFields(Object.keys(orderLevel).length > 0 ? orderLevel : null)
        const byItem: Record<number, Record<string, boolean>> = {}
        itemsArr.forEach((entry, i) => {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const obj = entry as Record<string, boolean>
            const filtered: Record<string, boolean> = {}
            Object.keys(obj).forEach((k) => { if (obj[k] === true) filtered[k] = true })
            if (Object.keys(filtered).length > 0) byItem[i] = filtered
          }
        })
        setReviewErrorFieldsByItem(Object.keys(byItem).length > 0 ? byItem : null)
      } else {
        setReviewErrorFields(raw as Record<string, boolean>)
        setReviewErrorFieldsByItem(null)
      }
    })()
    return () => { cancelled = true }
  }, [order?.id, order?.status])

  /** แปลงค่าเป็น boolean จริง (รองรับทั้ง boolean และ string จาก API); undefined/null = false (ซ่อนฟิลด์) ยกเว้นระบุ defaultVal */
  function toBool(v: unknown, defaultVal = false): boolean {
    if (v === undefined || v === null) return defaultVal
    return v === true || v === 'true'
  }

  /** โหลดการตั้งค่าฟิลด์ต่อหมวดหมู่แยก (ไม่พึ่ง loadInitialData) เพื่อให้ได้ข้อมูลแม้ request อื่นล้มเหลว */
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const [catRes, overrideRes] = await Promise.all([
          supabase.from('pr_category_field_settings').select('*'),
          supabase.from('pr_product_field_overrides').select('*'),
        ])
        if (cancelled) return
        if (catRes.error) {
          console.error('Error loading category field settings:', catRes.error)
        } else {
          const settingsMap: Record<string, Record<string, boolean>> = {}
          const salesMap: Record<string, boolean> = {}
          if (catRes.data && Array.isArray(catRes.data)) {
            catRes.data.forEach((row: any) => {
              const cat = row.category
              if (cat != null && String(cat).trim() !== '') {
                const key = String(cat).trim()
                settingsMap[key] = {
                  product_name: toBool(row.product_name, true),
                  ink_color: toBool(row.ink_color),
                  layer: toBool(row.layer),
                  cartoon_pattern: toBool(row.cartoon_pattern),
                  line_pattern: toBool(row.line_pattern),
                  font: toBool(row.font),
                  line_1: toBool(row.line_1),
                  line_2: toBool(row.line_2),
                  line_3: toBool(row.line_3),
                  quantity: toBool(row.quantity, true),
                  unit_price: toBool(row.unit_price, true),
                  notes: toBool(row.notes),
                  attachment: toBool(row.attachment),
                }
                salesMap[key] = row.is_active_for_sales !== false
              }
            })
          }
          setCategoryFieldSettings(settingsMap)
          setCategorySalesActive(salesMap)
        }
        if (overrideRes.error) {
          console.error('Error loading product field overrides:', overrideRes.error)
        } else {
          const overridesMap: Record<string, Record<string, boolean | null | 'required'>> = {}
          if (overrideRes.data && Array.isArray(overrideRes.data)) {
            overrideRes.data.forEach((row: any) => {
              const pid = row.product_id
              if (!pid) return
              const requiredFields = new Set<string>(Array.isArray(row.required_fields) ? row.required_fields : [])
              overridesMap[pid] = {
                ...Object.fromEntries(
                  ['product_name', 'ink_color', 'layer', 'cartoon_pattern', 'line_pattern', 'font', 'line_1', 'line_2', 'line_3', 'quantity', 'unit_price', 'notes', 'attachment']
                    .map((key) => [key, requiredFields.has(key) ? 'required' : row[key] ?? null]),
                ),
              }
            })
          }
          setProductFieldOverrides(overridesMap)
        }
      } catch (e) {
        if (!cancelled) console.error('Error loading field settings:', e)
      }
    })()
    return () => { cancelled = true }
  }, [])

  async function fetchClaimRefMeta(orders: Order[]): Promise<Record<string, ClaimRefMeta>> {
    const meta: Record<string, ClaimRefMeta> = {}
    for (const order of orders) {
      meta[order.id] = { hasPending: false, hasDraft: false, latestReqBillNo: null }
    }

    const ids = orders.map((order) => order.id)
    const chunkSize = 100
    const reqRows: ClaimRequestMetaRow[] = []
    for (let index = 0; index < ids.length; index += chunkSize) {
      const chunk = ids.slice(index, index + chunkSize)
      if (!chunk.length) continue
      const { data } = await supabase
        .from('or_claim_requests')
        .select('ref_order_id, status, created_claim_order_id, reviewed_at')
        .in('ref_order_id', chunk)
        .in('status', ['pending', 'approved', 'draft'])
      if (data) reqRows.push(...(data as ClaimRequestMetaRow[]))
    }

    for (const row of reqRows) {
      if (!meta[row.ref_order_id]) continue
      if (row.status === 'pending') meta[row.ref_order_id].hasPending = true
      else if (row.status === 'draft') meta[row.ref_order_id].hasDraft = true
    }

    const bestApproved = new Map<string, { reviewedAt: string; claimOrderId: string }>()
    for (const row of reqRows) {
      if (row.status !== 'approved' || !row.created_claim_order_id) continue
      const reviewedAt = row.reviewed_at || ''
      const previous = bestApproved.get(row.ref_order_id)
      if (!previous || reviewedAt > previous.reviewedAt) {
        bestApproved.set(row.ref_order_id, { reviewedAt, claimOrderId: row.created_claim_order_id })
      }
    }

    const claimOrderIds = [...new Set([...bestApproved.values()].map((row) => row.claimOrderId))]
    const billByOrderId: Record<string, string> = {}
    for (let index = 0; index < claimOrderIds.length; index += chunkSize) {
      const chunk = claimOrderIds.slice(index, index + chunkSize)
      const { data } = await supabase.from('or_orders').select('id, bill_no').in('id', chunk)
      for (const row of data || []) {
        if (row.bill_no) billByOrderId[row.id] = row.bill_no
      }
    }
    for (const [refOrderId, approved] of bestApproved) {
      if (meta[refOrderId]) meta[refOrderId].latestReqBillNo = billByOrderId[approved.claimOrderId] || null
    }
    return meta
  }

  /** เมื่อเปิด Modal เคลม: โหลดรายการบิลและ claim_type */
  useEffect(() => {
    if (!claimModalOpen) return
    setClaimStep(1)
    setSelectedClaimRefOrder(null)
    setSelectedClaimType('')
    setClaimSupportingUrl('')
    setClaimDescription('')
    setClaimFilterSearch('')
    setClaimFilterChannel('')
    setClaimSearchResults(null)
    setClaimSearchLoading(false)
    setClaimDraftItems([])
    setClaimShippingCost(0)
    setEditingClaimDraftId(null)
    setClaimRefMetaByOrderId({})
    setClaimOrdersLoading(true)
    ;(async () => {
      try {
        const [ordersRes, typesRes] = await Promise.all([
          supabase.from('or_orders').select('*').not('bill_no', 'is', null).eq('status', 'จัดส่งแล้ว').order('created_at', { ascending: false }).limit(500),
          supabase.from('claim_type').select('code, name').order('sort_order', { ascending: true }),
        ])
        const orders = (ordersRes.data || []) as Order[]
        if (ordersRes.data) setClaimOrders(orders)
        if (typesRes.data) setClaimTypes(typesRes.data as { code: string; name: string }[])

        setClaimRefMetaByOrderId(await fetchClaimRefMeta(orders))

        // ถ้ามีร่างรอโหลด → เติมข้อมูลร่างและกระโดดไปขั้นแก้รายการ (step 3)
        const pd = pendingClaimDraftRef.current
        if (pd) {
          pendingClaimDraftRef.current = null
          let ref = orders.find((o) => o.id === pd.ref_order_id) || null
          if (!ref) {
            const { data: refData } = await supabase
              .from('or_orders')
              .select('*')
              .eq('id', pd.ref_order_id)
              .maybeSingle()
            ref = (refData as Order) || null
          }
          if (ref) {
            const snapItems = (pd.proposed_snapshot?.items || []) as Record<string, unknown>[]
            setSelectedClaimRefOrder(ref)
            setSelectedClaimType(pd.claim_type || '')
            setClaimDescription(
              (pd.claim_description || String(pd.proposed_snapshot?.order?.claim_details ?? '') || '').trim(),
            )
            setClaimSupportingUrl(pd.supporting_url || '')
            setClaimDraftItems(snapItems.map((it, idx) => snapshotItemToClaimDraftRow(it, idx)))
            setClaimShippingCost(Number(pd.proposed_snapshot?.order?.shipping_cost) || 0)
            setEditingClaimDraftId(pd.id)
            setClaimStep(3)
          } else {
            setMessageModal({ open: true, title: 'เปิดร่างไม่สำเร็จ', message: 'ไม่พบบิลอ้างอิงของร่างนี้ (อาจถูกลบหรือเปลี่ยนสถานะ)' })
          }
        }
      } catch (e) {
        console.error('Error loading claim data:', e)
      } finally {
        setClaimOrdersLoading(false)
      }
    })()
  }, [claimModalOpen])

  /** ค้นจากฐานข้อมูลโดยตรง เพื่อไม่ติดเพดานรายการล่าสุด 500 บิลของหน้าเริ่มต้น */
  useEffect(() => {
    if (!claimModalOpen || claimStep !== 1) return
    const search = claimFilterSearch.trim()
    if (!search) {
      setClaimSearchResults(null)
      setClaimSearchLoading(false)
      return
    }

    let cancelled = false
    const timer = window.setTimeout(async () => {
      setClaimSearchLoading(true)
      try {
        let query = supabase
          .from('or_orders')
          .select('*')
          .not('bill_no', 'is', null)
          .eq('status', 'จัดส่งแล้ว')
          .or(buildIlikeOr(search, ['bill_no', 'customer_name', 'channel_order_no', 'express_receipt_number']))
          .order('created_at', { ascending: false })
          .limit(100)
        if (claimFilterChannel.trim()) query = query.eq('channel_code', claimFilterChannel.trim())

        const { data, error } = await query
        if (error) throw error
        const results = (data || []) as Order[]
        const resultMeta = await fetchClaimRefMeta(results)
        if (!cancelled) {
          setClaimSearchResults(results)
          setClaimRefMetaByOrderId((current) => ({ ...current, ...resultMeta }))
        }
      } catch (error) {
        console.error('Error searching claim reference orders:', error)
        if (!cancelled) setClaimSearchResults([])
      } finally {
        if (!cancelled) setClaimSearchLoading(false)
      }
    }, 300)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [claimModalOpen, claimStep, claimFilterSearch, claimFilterChannel])

  /** เปิดร่างเคลมเข้า modal เพื่อแก้ต่อ (จากแท็บบันทึกร่างในบิลเคลม) */
  useEffect(() => {
    const onLoadDraft = (e: Event) => {
      const draft = (e as CustomEvent<{ draft?: ClaimDraftRecord }>).detail?.draft
      if (!draft?.id) return
      pendingClaimDraftRef.current = draft
      setClaimModalOpen(true)
    }
    window.addEventListener('load-claim-draft', onLoadDraft)
    return () => window.removeEventListener('load-claim-draft', onLoadDraft)
  }, [])

  /** หมวดที่ปิดการขาย — ไม่แสดงใน datalist เลือกสินค้า (รายการเดิมในออเดอร์ยังใช้ `products` เต็มรายการได้) */
  function isProductCategoryActiveForOrder(p: { product_category?: string | null }): boolean {
    const c = (p.product_category || '').trim()
    if (!c) return true
    return categorySalesActive[c] !== false
  }

  /**
   * โหลดราคาสินค้าเฉพาะช่องทางขายปัจจุบันแบบแบ่งหน้า
   * เพื่อลด payload และกันชนเพดาน row limit ของ PostgREST
   */
  async function loadChannelPricesForCode(channelCode: string) {
    const normalized = (channelCode || '').trim()
    if (!normalized || CHANNELS_MANUAL_PRICE.includes(normalized)) {
      setProductChannelPriceMap({})
      return
    }
    try {
      const nextMap: Record<string, number> = {}
      let from = 0
      while (true) {
        const to = from + CHANNEL_PRICE_PAGE_SIZE - 1
        const { data, error } = await supabase
          .from('pr_product_channel_prices')
          .select('product_id, channel_code, sale_price')
          .eq('channel_code', normalized)
          .range(from, to)
        if (error) throw error
        const rows = (data || []) as Array<{ product_id: string; channel_code: string; sale_price: number }>
        rows.forEach((row) => {
          nextMap[`${row.product_id}__${row.channel_code}`] = Number(row.sale_price) || 0
        })
        if (rows.length < CHANNEL_PRICE_PAGE_SIZE) break
        from += CHANNEL_PRICE_PAGE_SIZE
      }
      setProductChannelPriceMap(nextMap)
    } catch (error) {
      console.error('Error loading product channel prices:', error)
      setProductChannelPriceMap({})
    }
  }

  async function loadInitialData() {
    try {
      const [productsRes, patternsRes, channelsRes, inkTypesRes, fontsRes, categorySettingsRes, promotionsRes, productOverridesRes, stockBalancesRes, orderNoPrefixesRes] = await Promise.all([
        fetchAllSupabasePagesResult((from, to) => supabase.from('pr_products').select('*').eq('is_active', true).in('product_type', ['FG', 'PP']).order('id').range(from, to)),
        fetchAllSupabasePagesResult((from, to) => supabase.from('cp_cartoon_patterns').select('*').eq('is_active', true).order('id').range(from, to)),
        supabase.from('channels').select('channel_code, channel_name, default_carrier'),
        supabase.from('ink_types').select('id, ink_name').order('ink_name'),
        supabase.from('fonts').select('font_code, font_name').eq('is_active', true).order('font_code', { ascending: true }),
        supabase.from('pr_category_field_settings').select('*'),
        // Include inactive promotions so historical/QT-PC selections can still be
        // rendered and preserved; the picker filters them unless already selected.
        supabase.from('promotion').select('*'),
        supabase.from('pr_product_field_overrides').select('*'),
        fetchReservationStock('order', order?.id || null),
        supabase.from('or_channel_order_no_prefixes').select('channel_code, prefix, is_active').eq('is_active', true),
      ])

      if (productsRes.data) setProducts(productsRes.data)
      if (stockBalancesRes.data) {
        const nextStockMap: Record<string, ProductStockSnapshot> = {}
        ;(stockBalancesRes.data || []).forEach((row: { product_id: string; on_hand: number | null; reserved: number | null; safety_stock: number | null; own_reserved?: number }) => {
          const onHand = Number(row.on_hand || 0)
          const reserved = Number(row.reserved || 0)
          const safety = Number(row.safety_stock || 0)
          nextStockMap[String(row.product_id)] = {
            on_hand: onHand,
            reserved,
            safety_stock: safety,
            available_to_sell: onHand - reserved + Number(row.own_reserved || 0),
          }
        })
        setProductStockMap(nextStockMap)
      } else {
        setProductStockMap({})
      }
      if (patternsRes.data) setCartoonPatterns(patternsRes.data)
      if (channelsRes.data) setChannels(channelsRes.data)
      if (promotionsRes.data) {
        // ลำดับตามที่จัดไว้ในหน้าตั้งค่า (แถวที่ยังไม่มี sort_order ตกไปท้ายและเรียงตามชื่อ)
        const rows = promotionsRes.data as PromotionDefinition[]
        setPromotions(
          [...rows].sort(
            (a, b) =>
              (a.sort_order ?? Number.MAX_SAFE_INTEGER) - (b.sort_order ?? Number.MAX_SAFE_INTEGER) ||
              a.name.localeCompare(b.name),
          ),
        )
      }
      if (inkTypesRes.data) setInkTypes(inkTypesRes.data)
      if (fontsRes.data) setFonts(fontsRes.data)

      if (orderNoPrefixesRes.data && Array.isArray(orderNoPrefixesRes.data)) {
        const map: Record<string, string[]> = {}
        ;(orderNoPrefixesRes.data || []).forEach((row: any) => {
          const cc = String(row.channel_code || '').trim()
          const px = String(row.prefix || '').trim()
          if (!cc || !px) return
          if (!map[cc]) map[cc] = []
          if (!map[cc].includes(px)) map[cc].push(px)
        })
        Object.keys(map).forEach((k) => map[k].sort((a, b) => a.localeCompare(b)))
        setChannelOrderNoPrefixMap(map)
      } else {
        setChannelOrderNoPrefixMap({})
      }
      
      // โหลดการตั้งค่าฟิลด์ต่อหมวดหมู่ (แปลงเป็น boolean จริง เพื่อกันค่า string "false" ที่เป็น truthy)
      const settingsMap: Record<string, Record<string, boolean>> = {}
      const salesMap: Record<string, boolean> = {}
      if (categorySettingsRes.data && Array.isArray(categorySettingsRes.data)) {
        categorySettingsRes.data.forEach((row: any) => {
          const cat = row.category
          if (cat != null && String(cat).trim() !== '') {
            const key = String(cat).trim()
            settingsMap[key] = {
              product_name: toBool(row.product_name, true),
              ink_color: toBool(row.ink_color),
              layer: toBool(row.layer),
              cartoon_pattern: toBool(row.cartoon_pattern),
              line_pattern: toBool(row.line_pattern),
              font: toBool(row.font),
              line_1: toBool(row.line_1),
              line_2: toBool(row.line_2),
              line_3: toBool(row.line_3),
              quantity: toBool(row.quantity, true),
              unit_price: toBool(row.unit_price, true),
              notes: toBool(row.notes),
              attachment: toBool(row.attachment),
            }
            salesMap[key] = row.is_active_for_sales !== false
          }
        })
      }
      setCategoryFieldSettings(settingsMap)
      setCategorySalesActive(salesMap)

      // โหลด product-level field overrides
      const overridesMap: Record<string, Record<string, boolean | null | 'required'>> = {}
      if (productOverridesRes.data && Array.isArray(productOverridesRes.data)) {
        productOverridesRes.data.forEach((row: any) => {
          const pid = row.product_id
          if (!pid) return
          const requiredFields = new Set<string>(Array.isArray(row.required_fields) ? row.required_fields : [])
          overridesMap[pid] = {
            ...Object.fromEntries(
              ['product_name', 'ink_color', 'layer', 'cartoon_pattern', 'line_pattern', 'font', 'line_1', 'line_2', 'line_3', 'quantity', 'unit_price', 'notes', 'attachment']
                .map((key) => [key, requiredFields.has(key) ? 'required' : row[key] ?? null]),
            ),
          }
        })
      }
      setProductFieldOverrides(overridesMap)
    } catch (error) {
      console.error('Error loading data:', error)
    }
  }

  /** เช็คว่าฟิลด์นี้ควรแสดงหรือไม่ สำหรับ item ที่ index นี้ — ตรวจสอบ product override ก่อน แล้ว fallback ไปหมวดหมู่ */
  function isFieldEnabled(itemIndex: number, fieldKey: string): boolean {
    const item = items[itemIndex]
    if (!item?.product_id) return true

    // หา product จาก id ก่อน; ถ้าไม่เจอลองจาก product_name (เผื่อ type ไม่ตรง)
    let product = products.find(p => String(p.id) === String(item.product_id))
    if (!product && item.product_name) {
      product = products.find(
        p => p.product_name && String(p.product_name).trim().toLowerCase() === String(item.product_name).trim().toLowerCase()
      )
    }
    if (!product) return true

    // 1. ตรวจสอบ product-level override ก่อน
    const productId = String(product.id)
    const overrides = productFieldOverrides[productId]
    if (overrides) {
      const overrideVal = overrides[fieldKey]
      if (overrideVal !== undefined && overrideVal !== null) {
        return overrideVal === true || overrideVal === 'required'
      }
    }

    // 2. Fallback ไปดูค่าจากหมวดหมู่
    const catRaw = (product as { product_category?: string | null }).product_category
    if (catRaw === undefined || catRaw === null || String(catRaw).trim() === '') return true

    const catKey = String(catRaw).trim()
    const categorySettings = categoryFieldSettings[catKey]
    if (!categorySettings) return true

    const v = categorySettings[fieldKey] as boolean | string | undefined
    if (v === undefined || v === null) return true
    return v === true || v === 'true'
  }

  function normalizeMarketplaceFormItems(source: Partial<OrderItem>[]) {
    return source.map((item) => {
      const product = products.find((p) => String(p.id) === String(item.product_id))
      return normalizeMarketplaceItem(item, (key) => resolveFieldEnabled(product, key, {
        categorySettings: categoryFieldSettings, productOverrides: productFieldOverrides,
      }))
    })
  }

  useEffect(() => {
    if (marketplaceCorrectionMode || !order?.source_marketplace_order_id || readOnly || viewOnly || !products.length) return
    const next = normalizeMarketplaceFormItems(items)
    if (next.some((item, index) => item !== items[index])) setItems(next)
  }, [items, products, categoryFieldSettings, productFieldOverrides, order?.source_marketplace_order_id, readOnly, viewOnly]) // eslint-disable-line react-hooks/exhaustive-deps

  async function loadShippingFeeRules() {
    try {
      const [settingsResult, rangesResult, areaRulesResult] = await Promise.all([
        supabase.from('or_shipping_fee_settings').select('auto_calculate_enabled, charge_promotion_orders, special_area_enabled').eq('id', 1).maybeSingle(),
        supabase.from('or_shipping_fee_ranges').select('min_amount, max_amount, shipping_fee').order('sort_order').order('min_amount'),
        supabase.from('or_shipping_area_rules').select('*').eq('is_active', true),
      ])
      if (settingsResult.error) throw settingsResult.error
      if (rangesResult.error) throw rangesResult.error
      if (areaRulesResult.error) throw areaRulesResult.error
      if (settingsResult.data) setShippingFeeSettings({
        auto_calculate_enabled: settingsResult.data.auto_calculate_enabled === true,
        charge_promotion_orders: settingsResult.data.charge_promotion_orders !== false,
        special_area_enabled: settingsResult.data.special_area_enabled === true,
      })
      setShippingFeeRanges((rangesResult.data || []).map((row) => ({
        min_amount: Number(row.min_amount || 0),
        max_amount: row.max_amount == null ? null : Number(row.max_amount),
        shipping_fee: Number(row.shipping_fee || 0),
      })))
      setShippingAreaRules((areaRulesResult.data || []).map((row) => ({ ...row, surcharge: Number(row.surcharge || 0) })) as ShippingAreaRule[])
    } catch (error) {
      console.warn('[OrderForm] shipping fee rules unavailable (migration 528 not applied?):', error)
      setShippingFeeSettings({ auto_calculate_enabled: false, charge_promotion_orders: true, special_area_enabled: false })
      setShippingFeeRanges([])
      setShippingAreaRules([])
    }
  }

  /** เช็คสถานะ Override เปิด (บังคับกรอก) ของสินค้าในแถว */
  function isFieldRequired(itemIndex: number, fieldKey: string): boolean {
    const item = items[itemIndex]
    if (!item?.product_id) return false
    let product = products.find(p => String(p.id) === String(item.product_id))
    if (!product && item.product_name) {
      product = products.find(
        p => p.product_name && String(p.product_name).trim().toLowerCase() === String(item.product_name).trim().toLowerCase()
      )
    }
    if (!product) return false
    return productFieldOverrides[String(product.id)]?.[fieldKey] === 'required'
  }

  /** รหัสฟอนต์เริ่มต้นตาม role ผู้ใช้ — sales-pump ใช้ TH01, role อื่นใช้ F01 */
  const defaultFontCode = normalizeRole(user?.role) === 'sales-pump' ? 'TH01' : 'F01'

  const defaultFontName = useMemo(() => {
    if (!fonts.length) return ''
    const match = fonts.find(
      (f) => String(f.font_code || '').trim().toUpperCase() === defaultFontCode
    )
    return (match?.font_name || fonts[0]?.font_name || '').trim()
  }, [fonts, defaultFontCode])

  useEffect(() => {
    if (marketplaceCorrectionMode || nameLinesOnlyMode || !defaultFontName || items.length === 0) return
    const nextItems = items.map((item, index) => {
      if (!isFieldEnabled(index, 'font')) return item
      if (String(item.font || '').trim()) return item
      return { ...item, font: defaultFontName }
    })
    const changed = nextItems.some((item, index) => item !== items[index])
    if (changed) setItems(nextItems)
  }, [items, defaultFontName, categoryFieldSettings, productFieldOverrides, products, nameLinesOnlyMode]) // eslint-disable-line react-hooks/exhaustive-deps

  // ซิงก์ของแถมอัตโนมัติให้ตรงกับสินค้าต้นทางเสมอ
  useEffect(() => {
    if (marketplaceCorrectionMode || readOnly || viewOnly || nameLinesOnlyMode || products.length === 0) return
    const tubeReconciled = reconcileTubeGiftItems(items, products)
    const nextItems = reconcileJumboSharpenerGiftItems(tubeReconciled, products)
    if (nextItems === items) return
    setItems(nextItems)
    rebuildSearchTerms(nextItems)
  }, [items, products, readOnly, viewOnly, nameLinesOnlyMode])

  // คำนวณราคารวมจากรายการสินค้า
  function calculateItemsTotal() {
    return calculateChargeableItemsTotal(items, isCondoSubRow)
  }

  function promotionItems(sourceItems: typeof items): PromotionOrderItem[] {
    return sourceItems
      .filter((item) => !isCondoSubRow(item))
      .map((item) => {
        const product = products.find((candidate) => candidate.id === item.product_id)
        return {
          product_id: item.product_id || null,
          product_name: item.product_name || product?.product_name || null,
          product_category: product?.product_category || null,
          quantity: item.quantity || 0,
          unit_price: item.unit_price || 0,
          is_free: !!(item as { is_free?: boolean }).is_free,
        }
      })
  }

  function getPromotionEvaluations(
    sourceItems: typeof items,
    selectedIds = selectedPromotionIds,
    applicationCounts = promotionApplicationCounts,
  ) {
    const selected = selectedIds.map((id) => promotions.find((promotion) => promotion.id === id)).filter(Boolean) as PromotionDefinition[]
    const subtotal = CHANNELS_MANUAL_PRICE.includes(formData.channel_code || '')
      ? Number(formData.price || 0)
      : calculateChargeableItemsTotal(sourceItems, isCondoSubRow)
    return evaluatePromotions(selected, promotionItems(sourceItems), {
      channel_code: formData.channel_code || '',
      // วันธุรกิจประเทศไทย (UTC+7) เพื่อไม่ให้ช่วง 00:00–06:59 ถูกนับเป็นวันก่อนหน้า
      order_date: new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10),
      order_subtotal: subtotal,
      application_counts: applicationCounts,
    })
  }

  function updateSelectedPromotions(nextIds: string[], requestedCounts = promotionApplicationCounts) {
    if (claimFinancialLocked || order?.prebill_price_locked) return
    setLegacyPromotionToRestore(null)
    const nextCounts = Object.fromEntries(nextIds.map((id) => {
      const promotion = promotions.find((item) => item.id === id)
      const limit = promotion ? promotionApplicationLimit(promotion) : 1
      return [id, Math.min(limit, Math.max(1, Math.floor(Number(requestedCounts[id]) || 1)))]
    }))
    setSelectedPromotionIds(nextIds)
    setPromotionApplicationCounts(nextCounts)
    const selected = nextIds.map((id) => promotions.find((promotion) => promotion.id === id)).filter(Boolean) as PromotionDefinition[]
    const results = getPromotionEvaluations(items, nextIds, nextCounts)
    const hasRuleBasedPromotion = selected.some((promotion) => promotion.rule_type !== 'legacy')
    const automaticDiscount = totalPromotionDiscount(results)
    setDiscountType('baht')
    setFormData((current) => ({
      ...current,
      promotion: selected.map((promotion) => promotion.name).join(', '),
      discount: hasRuleBasedPromotion ? automaticDiscount : (nextIds.length ? current.discount : 0),
    }))
  }

  useEffect(() => {
    const channelCode = formData.channel_code || ''
    if (!channelCode || selectedPromotionIds.length === 0) return
    const allowedIds = selectedPromotionIds.filter((id) => {
      const promotion = promotions.find((item) => item.id === id)
      return !!promotion && promotionMatchesChannel(promotion, channelCode)
    })
    if (allowedIds.length !== selectedPromotionIds.length) updateSelectedPromotions(allowedIds)
    // การเปลี่ยนช่องทางต้องถอนโปรโมชั่นที่ไม่ร่วมรายการออกจากบิลทันที
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.channel_code, promotions])

  function renderPromotionChoice(promotion: PromotionDefinition, showStar = false) {
    const checked = selectedPromotionIds.includes(promotion.id)
    const result = livePromotionResults.find((item) => item.promotion_id === promotion.id)
    const applicationLimit = promotionApplicationLimit(promotion)
    return (
      <div key={promotion.id} className={`flex items-start gap-2 rounded-md px-2 py-1.5 text-sm ${formDisabled ? '' : 'hover:bg-blue-50'}`}>
        <label className={`flex min-w-0 flex-1 items-start gap-2 ${formDisabled || order?.prebill_price_locked ? '' : 'cursor-pointer'}`}>
          <input
            type="checkbox"
            checked={checked}
            disabled={formDisabled || order?.prebill_price_locked}
            onChange={(event) => updateSelectedPromotions(event.target.checked
              ? [...selectedPromotionIds, promotion.id]
              : selectedPromotionIds.filter((id) => id !== promotion.id))}
            className="mt-0.5 h-4 w-4 rounded border-gray-300 accent-blue-600"
          />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{showStar && <span className="mr-1 text-amber-500">★</span>}{promotion.name}</span>
            {checked && result?.checked && (
              <span className={`ml-2 text-xs font-semibold ${result.passed ? 'text-emerald-600' : 'text-red-600'}`}>
                {result.passed ? 'ผ่าน' : 'ไม่ผ่าน'}
              </span>
            )}
          </span>
        </label>
        {applicationLimit > 1 && (
          <input
            type="number"
            inputMode="numeric"
            min="1"
            max={applicationLimit}
            step="1"
            value={promotionApplicationCounts[promotion.id] || 1}
            disabled={formDisabled || order?.prebill_price_locked || !checked}
            onWheel={(event) => event.currentTarget.blur()}
            onChange={(event) => updateSelectedPromotions(selectedPromotionIds, {
              ...promotionApplicationCounts,
              [promotion.id]: Math.min(applicationLimit, Math.max(1, Math.floor(Number(event.target.value) || 1))),
            })}
            aria-label={`จำนวน ${promotion.name} ต่อบิล`}
            title={`ระบุจำนวนที่ใช้ (สูงสุด ${applicationLimit})`}
            className="w-14 shrink-0 appearance-none rounded-md border px-2 py-1 text-center text-xs tabular-nums [appearance:textfield] disabled:bg-gray-100 disabled:text-gray-400 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
        )}
      </div>
    )
  }

  const livePromotionResults = useMemo(
    () => getPromotionEvaluations(items),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, products, promotions, selectedPromotionIds, promotionApplicationCounts, formData.channel_code, formData.price],
  )
  const approvedPrebillPriceLocked = order?.prebill_price_locked === true
  const claimFinancialLocked = order?.bill_no?.toUpperCase().startsWith('REQ') === true
  const promotionDiscountLocked = claimFinancialLocked || approvedPrebillPriceLocked || selectedPromotionIds.some((id) => {
    const promotion = promotions.find((item) => item.id === id)
    return !!promotion && promotion.rule_type !== 'legacy'
  })
  const selectedPromotionDefinitions = useMemo(
    () => selectedPromotionIds
      .map((id) => promotions.find((promotion) => promotion.id === id))
      .filter(Boolean) as PromotionDefinition[],
    [promotions, selectedPromotionIds],
  )
  const hasFreeShippingPromotion = selectedPromotionDefinitions.some((promotion) =>
    promotion.free_shipping === true && livePromotionResults.some((result) => result.promotion_id === promotion.id && result.passed),
  )
  const orderBusinessDate = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const orderCarrier = channels.find((channel) => channel.channel_code.trim().toUpperCase() === String(formData.channel_code || '').trim().toUpperCase())?.default_carrier || ''
  const matchedShippingAreaRule = useMemo(() => findShippingAreaRule(shippingAreaRules, {
    carrier: orderCarrier,
    channel_code: formData.channel_code,
    postal_code: formData.postal_code,
    province: formData.province,
    district: formData.district,
    sub_district: formData.sub_district,
    order_date: orderBusinessDate,
  }), [shippingAreaRules, orderCarrier, formData.channel_code, formData.postal_code, formData.province, formData.district, formData.sub_district, orderBusinessDate])
  const orderSubtotalForShipping = CHANNELS_MANUAL_PRICE.includes(formData.channel_code || '')
    ? Number(formData.price || 0)
    : calculateChargeableItemsTotal(items, isCondoSubRow)
  const matchedShippingRange = shippingFeeRanges.find((range) =>
    orderSubtotalForShipping >= range.min_amount && (range.max_amount == null || orderSubtotalForShipping <= range.max_amount),
  )
  const standardShippingFee = matchedShippingRange ? matchedShippingRange.shipping_fee : 0
  const specialAreaSurcharge = shippingFeeSettings.special_area_enabled && matchedShippingAreaRule
    ? Number(matchedShippingAreaRule.surcharge || 0)
    : 0
  const baseShippingWaived = hasFreeShippingPromotion || (selectedPromotionIds.length > 0 && !shippingFeeSettings.charge_promotion_orders)
  const shippingCharge = calculateShippingCharge(standardShippingFee, specialAreaSurcharge, baseShippingWaived)
  const legacyPickupFinancialLocked = !!order && Number(order.shipping_cost || 0) > 0 && isCurrentBillSelfPickup() && formData.channel_code === order.channel_code
  const conversionShippingLocked = !!order?.converted_from_self_pickup_at && order?.fulfillment_method === 'shipping'
  const automaticShippingActive = !conversionShippingLocked && (hasFreeShippingPromotion || shippingFeeSettings.auto_calculate_enabled || shippingFeeSettings.special_area_enabled)
  const promotionsForSelection = useMemo(
    () => promotions
      .filter((promotion) => {
        return (promotion.is_active || selectedPromotionIds.includes(promotion.id))
          && promotionMatchesChannel(promotion, formData.channel_code || '')
      })
      .sort((a, b) => Number(selectedPromotionIds.includes(b.id)) - Number(selectedPromotionIds.includes(a.id))),
    [promotions, selectedPromotionIds, formData.channel_code],
  )
  const featuredPromotions = useMemo(
    () => promotionsForSelection.filter((promotion) => promotion.is_featured === true),
    [promotionsForSelection],
  )

  useEffect(() => {
    if (claimFinancialLocked || order?.prebill_price_locked || legacyPickupFinancialLocked) return
    if (!selectedPromotionIds.length) return
    const selected = selectedPromotionIds.map((id) => promotions.find((promotion) => promotion.id === id)).filter(Boolean) as PromotionDefinition[]
    if (!selected.some((promotion) => promotion.rule_type !== 'legacy')) return
    const expected = totalPromotionDiscount(livePromotionResults)
    setDiscountType('baht')
    setFormData((current) => current.discount === expected ? current : { ...current, discount: expected })
  }, [livePromotionResults, promotions, selectedPromotionIds, order?.prebill_price_locked, legacyPickupFinancialLocked, claimFinancialLocked])

  useEffect(() => {
    if (claimFinancialLocked) return
    if (legacyPickupFinancialLocked) return
    if (isCurrentBillSelfPickup()) {
      setFormData((current) => current.shipping_cost === 0 ? current : { ...current, shipping_cost: 0 })
      return
    }
    if (order?.prebill_price_locked || conversionShippingLocked) return
    let nextShipping: number | null = null
    if (hasFreeShippingPromotion || shippingFeeSettings.auto_calculate_enabled || shippingFeeSettings.special_area_enabled) {
      nextShipping = shippingFeeSettings.auto_calculate_enabled || baseShippingWaived
        ? shippingCharge.total_shipping_fee
        : shippingCharge.special_area_surcharge
    }
    if (nextShipping == null) return
    setFormData((current) => current.shipping_cost === nextShipping ? current : { ...current, shipping_cost: nextShipping })
  }, [hasFreeShippingPromotion, shippingFeeSettings.auto_calculate_enabled, shippingFeeSettings.special_area_enabled, baseShippingWaived, shippingCharge.total_shipping_fee, shippingCharge.special_area_surcharge, order?.prebill_price_locked, formData.channel_code, order?.fulfillment_method, channelMeta, conversionShippingLocked, legacyPickupFinancialLocked, claimFinancialLocked])

  const isManualPriceChannel = CHANNELS_MANUAL_PRICE.includes(formData.channel_code || '')

  /** ช่องทางที่แสดงใน dropdown เปิดบิล — กรองตาม role + is_active (superadmin/admin เห็นทั้งหมด)
   *  ถ้า channelMeta ว่าง (migration 280 ยังไม่รัน) จะไม่กรอง = พฤติกรรมเดิม
   *  คงช่องทางของบิลที่กำลังแก้ไขไว้เสมอ แม้ภายหลังถูกจำกัด/ปิดใช้งาน */
  const visibleChannels = useMemo(() => {
    const isAdmin = isAdminOrSuperadmin(user?.role)
    const myRole = normalizeRole(user?.role)
    const list = channels.filter((ch) => {
      const meta = channelMeta[ch.channel_code]
      if (meta && !meta.is_active) return false
      if (isAdmin) return true
      const roles = meta?.roles || []
      if (roles.length === 0) return true
      return roles.includes(myRole)
    })
    if (formData.channel_code && !list.some((c) => c.channel_code === formData.channel_code)) {
      const cur = channels.find((c) => c.channel_code === formData.channel_code)
      if (cur) return [cur, ...list]
    }
    return list
  }, [channels, channelMeta, user?.role, formData.channel_code])

  function getAutoProductPrice(productId?: string | null, channelCode?: string | null) {
    if (!productId || !channelCode) return 0
    return productChannelPriceMap[`${productId}__${channelCode}`] ?? 0
  }

  // คำนวณส่วนลดเป็นบาท (รองรับทั้งบาทและ %)
  function getDiscountInBaht(basePrice: number, discountValue: number, type: 'baht' | 'percent'): number {
    if (type === 'percent') {
      return Math.round(basePrice * (discountValue / 100) * 100) / 100
    }
    return discountValue
  }

  // คำนวณยอดสุทธิ
  function calculateTotal() {
    if (claimFinancialLocked) return
    const itemsTotal = calculateItemsTotal()
    
    setFormData(prev => {
      // ใช้ prev.channel_code แทน closure เพื่อป้องกัน stale value
      const isManual = CHANNELS_MANUAL_PRICE.includes(prev.channel_code || '')
      const basePrice = isManual ? (prev.price || 0) : itemsTotal
      let subtotal: number
      const discountBaht = getDiscountInBaht(basePrice, prev.discount || 0, discountType)
      // ยอดที่ใช้ชำระเป็นยอดรวมภาษีอยู่แล้ว จึงไม่บวก VAT ซ้ำอีก
      subtotal = basePrice + (prev.shipping_cost || 0) - discountBaht
      
      // ปัดเศษให้เป็น 2 ทศนิยมเพื่อหลีกเลี่ยง floating point error
      subtotal = Math.round(subtotal * 100) / 100
      
      return {
        ...prev,
        price: isManual ? (prev.price || 0) : itemsTotal,
        total_amount: subtotal
      }
    })
  }

  useEffect(() => {
    calculateTotal()
  }, [items, formData.shipping_cost, formData.discount, discountType, showTaxInvoice, formData.price, formData.channel_code, claimFinancialLocked])

  useEffect(() => {
    void loadChannelPricesForCode(formData.channel_code || '')
  }, [formData.channel_code])

  useEffect(() => {
    const currentChannel = formData.channel_code || ''
    if (claimFinancialLocked || order?.prebill_price_locked || !currentChannel || CHANNELS_MANUAL_PRICE.includes(currentChannel)) return

    setItems((prev) => {
      let changed = false
      const next = prev.map((item) => {
        if (!item.product_id) return item
        if (isCondoSubRow(item)) {
          if ((item.unit_price || 0) === 0) return item
          changed = true
          return { ...item, unit_price: 0 }
        }
        const autoPrice = getAutoProductPrice(String(item.product_id), currentChannel)
        if ((item.unit_price || 0) === autoPrice) return item
        changed = true
        return { ...item, unit_price: autoPrice }
      })
      return changed ? next : prev
    })
  }, [formData.channel_code, productChannelPriceMap, order?.prebill_price_locked, claimFinancialLocked])

  useEffect(() => {
    if (undoingRef.current) return
    const snapshot = {
      formData: { ...formData },
      items: items.map((item) => ({ ...item })),
    }
    undoStackRef.current.push(snapshot)
    if (undoStackRef.current.length > 50) {
      undoStackRef.current.shift()
    }
  }, [formData, items])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.key.toLowerCase() !== 'z') return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      const prev = undoStackRef.current.pop()
      if (!prev) return
      event.preventDefault()
      undoingRef.current = true
      setFormData(prev.formData)
      setItems(prev.items)
      window.setTimeout(() => {
        undoingRef.current = false
      }, 0)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  const usesDiscountApproval = !claimFinancialLocked && !order?.source_marketplace_order_id
    && !(order as (Order & { web_import_snapshot?: unknown }) | undefined)?.web_import_snapshot
    && !(order?.wy_imported && order.channel_code?.toUpperCase() === 'WY')
  function discountPreview(sourceItems = items): DiscountPreview {
    const price = isManualPriceChannel ? Number(formData.price || 0) : calculateChargeableItemsTotal(sourceItems.filter(i => i.product_id), isCondoSubRow)
    const discount = getDiscountInBaht(price, Number(formData.discount || 0), discountType)
    const shipping = isCurrentBillSelfPickup() && !legacyPickupFinancialLocked ? 0 : Number(formData.shipping_cost || 0)
    return {
      header: { price, shipping_cost: shipping, discount, total_amount: Math.round((price + shipping - discount) * 100) / 100,
        channel_code: formData.channel_code?.trim(), payment_method: formData.payment_method, fulfillment_method: isCurrentBillSelfPickup() ? 'self_pickup' : 'shipping' },
      items: sourceItems.filter(i => i.product_id).map(i => ({ product_id: i.product_id, quantity: i.quantity || 1,
        unit_price: isCondoSubRow(i) || i.is_free ? 0 : (i.unit_price || 0), is_free: !!i.is_free, is_detail_row: isCondoSubRow(i) })),
      promotions: selectedPromotionIds.map(id => ({ promotion_id: id, application_count: promotionApplicationCounts[id] || 1 })),
    }
  }
  async function validateDiscountCompletion(sourceItems = items) {
    if (!usesDiscountApproval || Number(formData.discount || 0) <= 0) return null
    const result = await checkSalesDiscount(order?.id || null, discountPreview(sourceItems))
    setDiscountCheck(result)
    if (discountBlocksCompletion(result)) throw new Error('ส่วนลดต้องได้รับอนุมัติจาก superadmin และตรงกับรายการปัจจุบันก่อนยืนยันบิล กรุณาบันทึกและส่งขออนุมัติส่วนลด')
    return result
  }

  async function handleSubmit(e: React.FormEvent, targetStatus: OrderStatus = 'รอลงข้อมูล') {
    e.preventDefault()
    targetStatus = billEditTargetStatusRef.current ?? targetStatus
    billEditTargetStatusRef.current = null
    if (!user || isMarketplaceReviewLocked(order)) return

    // Validation สำหรับบันทึก "รอลงข้อมูล" — บังคับแค่เลือกช่องทาง + สร้างบิลแล้ว
    if (!formData.channel_code || formData.channel_code.trim() === '') {
      setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเลือกช่องทาง' })
      return
    }

    {
      const channelCode = (formData.channel_code || '').trim()
      const orderNo = (formData.channel_order_no || '').trim()
      const expected = channelOrderNoPrefixMap[channelCode] || []
      const shouldCheck = expected.length > 0 && orderNo !== ''
      if (shouldCheck && !expected.some((p) => orderNo.startsWith(p))) {
        setMessageModal({
          open: true,
          title: 'แจ้งเตือน',
          message: `เลขคำสั่งซื้อไม่ตรงตามช่องทาง (ต้องขึ้นต้นด้วย: ${expected.join(', ')})`,
        })
        return
      }
    }

    if (!order?.bill_no) {
      setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณากดสร้างบิลก่อนบันทึก' })
      return
    }

    // ถ้ามีเลขพัสดุ เช็คซ้ำ (ไม่บังคับกรอก แต่ถ้ากรอกต้องไม่ซ้ำ)
    if (!isCurrentBillSelfPickup() && formData.tracking_number && formData.tracking_number.trim()) {
      const { data: dup, error } = await supabase
        .from('or_orders')
        .select('id')
        .eq('tracking_number', formData.tracking_number.trim())
        .neq('status', 'ยกเลิก')
        .neq('id', order?.id || '00000000-0000-0000-0000-000000000000')
        .limit(1)
      if (error) {
        setMessageModal({ open: true, title: 'เกิดข้อผิดพลาด', message: error.message })
        return
      }
      if (dup && dup.length > 0) {
        setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'เลขพัสดุซ้ำกับรายการในระบบ' })
        return
      }
    }

    // พยายาม match สินค้าที่ไม่มี product_id แต่มี product_name หรือรหัสสินค้า
    let hasUpdates = false
    const updatedItems = items.map((item, index) => {
      if (!order?.source_marketplace_order_id && !item.product_id && item.product_name?.trim()) {
        const searchName = item.product_name.toLowerCase().trim().replace(/\s+/g, ' ')
        
        // พยายาม match จากรหัสสินค้า (ตรงทุกตัว)
        let matchedProduct = products.find(
          p => p.product_code && p.product_code.toLowerCase().trim() === searchName
        )
        // หรือ match จากชื่อสินค้า (case-insensitive, normalize spaces)
        if (!matchedProduct) {
          matchedProduct = products.find(
            p => p.product_name.toLowerCase().trim().replace(/\s+/g, ' ') === searchName
          )
        }
        // ถ้ายังไม่ match ลอง match แบบ partial (ชื่อสินค้า)
        if (!matchedProduct) {
          matchedProduct = products.find(
            p => {
              const dbName = p.product_name.toLowerCase().trim().replace(/\s+/g, ' ')
              return dbName.includes(searchName) || searchName.includes(dbName)
            }
          )
        }
        
        if (matchedProduct) {
          console.log(`Auto-matched product for item ${index}:`, {
            searched: item.product_name,
            found: matchedProduct.product_name
          })
          hasUpdates = true
          return { ...item, product_id: matchedProduct.id, product_name: matchedProduct.product_name }
        } else {
          console.warn(`Could not match product for item ${index}:`, {
            searched: item.product_name,
            available_products: products.map(p => p.product_name).slice(0, 10)
          })
        }
      }
      return item
    })
    
    // อัพเดต items ถ้ามีการ match
    if (hasUpdates) {
      setItems(updatedItems)
      // รอ state อัพเดตแล้วค่อยบันทึก
      setTimeout(async () => {
        await handleSubmitInternal(updatedItems, targetStatus)
      }, 100)
      return
    }

      await handleSubmitInternal(items, targetStatus)
  }

  async function handleSubmitInternal(
    itemsToSave: typeof items,
    targetStatus: OrderStatus = 'รอลงข้อมูล',
    skipDesignAttachmentConfirmation = false,
    requestDiscountReason?: string,
  ) {
    if (!user) {
      console.error('User not found')
      setLoading(false)
      return
    }

    if (showTaxInvoice && !taxRequestLocked && !(order?.billing_details as Record<string,unknown> | null)?.account_confirmed_tax) {
      const errors = taxInvoiceErrors(taxInvoiceData)
      if (errors.length) { setMessageModal({open:true,title:'ตรวจข้อมูลใบกำกับภาษี',message:errors.join('\n')}); setLoading(false); return }
    }
    if (isMarketplaceReviewLocked(order)) return
    if (order?.source_marketplace_order_id) {
      if (!itemsToSave.length || itemsToSave.some((item) => !item.product_id)) {
        setMessageModal({ open: true, title: 'บันทึกไม่สำเร็จ', message: 'กรุณาตรวจสอบรายการสินค้าและ SKU ต้นทางก่อนบันทึก' })
        return
      }
      itemsToSave = normalizeMarketplaceFormItems(itemsToSave)
      setItems(itemsToSave)
    }

    const tubeQuantity = getTubeEligibleQuantity(itemsToSave, products)
    if (tubeQuantity > 0 && !findTubeGiftProduct(products)) {
      setMessageModal({
        open: true,
        title: 'ไม่พบสินค้าของแถม TUBE',
        message: `ไม่สามารถบันทึกบิลได้ เนื่องจากไม่พบรหัสสินค้า ${TUBE_GIFT_PRODUCT_CODE} หรือสินค้าถูกปิดใช้งาน กรุณาตรวจสอบข้อมูลสินค้า`,
      })
      return
    }

    const jumboSharpenerQuantity = getJumboSharpenerEligibleQuantity(itemsToSave, products)
    if (jumboSharpenerQuantity > 0 && !findJumboSharpenerGiftProduct(products)) {
      setMessageModal({
        open: true,
        title: 'ไม่พบสินค้าของแถมกบเหลา JUMBO',
        message: `ไม่สามารถบันทึกบิลได้ เนื่องจากไม่พบรหัสสินค้า ${JUMBO_SHARPENER_GIFT_PRODUCT_CODE} หรือสินค้าถูกปิดใช้งาน กรุณาตรวจสอบข้อมูลสินค้า`,
      })
      return
    }

    const tubeReconciledItems = marketplaceCorrectionMode ? itemsToSave : reconcileTubeGiftItems(itemsToSave, products)
    const reconciledItems = marketplaceCorrectionMode ? tubeReconciledItems : reconcileJumboSharpenerGiftItems(tubeReconciledItems, products)
    if (reconciledItems !== itemsToSave) {
      itemsToSave = reconciledItems
      setItems(reconciledItems)
      rebuildSearchTerms(reconciledItems)
    }

    // ทุกเส้นทางที่บันทึกเป็น "ข้อมูลครบ" ต้องมีรายละเอียดจัดส่งครบ
    // ยกเว้นช่องทางที่ปิดช่องที่อยู่หรือไม่ใช้ข้อมูลลูกค้าอยู่แล้ว
    if (targetStatus === 'ลงข้อมูลเสร็จสิ้น') {
      const channelCode = formData.channel_code?.trim() || ''
      const requiresCustomerShipping =
        !isCustomerAddressDisabled(channelCode) &&
        !CHANNELS_SKIP_CUSTOMER_FIELDS.includes(channelCode)
      const missingFields = requiresCustomerShipping
        ? getMissingCustomerShippingFields(formData, {
            requireRecipientName: CHANNELS_SHOW_CHANNEL_NAME.includes(channelCode),
          })
        : []

      if (missingFields.length > 0) {
        setMessageModal({
          open: true,
          title: 'ข้อมูลที่อยู่และเบอร์โทรไม่ครบ',
          message: `กรุณากรอกข้อมูลต่อไปนี้ให้ครบก่อนบันทึก (ข้อมูลครบ):\n${missingFields.map((field) => `• ${field}`).join('\n')}`,
        })
        return
      }
    }

    // ก่อนเปิดบิลเข้าสู่ workflow ต้องให้ตัวเลือก "ออกแบบ" และลิงก์ไฟล์แนบสอดคล้องกัน
    if (targetStatus === 'ลงข้อมูลเสร็จสิ้น' && !skipDesignAttachmentConfirmation) {
      const hasAttachmentLink = itemsToSave.some((item) => Boolean(item.file_attachment?.trim()))

      if (requiresConfirmDesign && !hasAttachmentLink) {
        setDesignAttachmentConfirm({
          title: 'ข้อมูลออกแบบไม่ครบ',
          message: 'เลือก “ออกแบบ” ไว้ แต่ยังไม่ได้กรอกลิงก์ไฟล์แนบ ต้องการยืนยันเปิดบิลต่อหรือไม่',
          itemsToSave,
        })
        return
      }

      if (!requiresConfirmDesign && hasAttachmentLink) {
        setDesignAttachmentConfirm({
          title: 'พบลิงก์ไฟล์แนบ',
          message: 'ไม่ได้เลือก “ออกแบบ” แต่พบลิงก์ไฟล์แนบ ต้องการยืนยันเปิดบิลต่อหรือไม่',
          itemsToSave,
        })
        return
      }
    }

    // Validation: prefix เลขคำสั่งซื้อให้ตรงช่องทาง (กันหลุดจาก flow อื่น)
    {
      const channelCode = (formData.channel_code || '').trim()
      if (!channelCode) {
        setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเลือกช่องทาง' })
        return
      }
      const orderNo = (formData.channel_order_no || '').trim()
      const expected = channelOrderNoPrefixMap[channelCode] || []
      const shouldCheck = expected.length > 0 && orderNo !== ''
      if (shouldCheck && !expected.some((p) => orderNo.startsWith(p))) {
        setMessageModal({
          open: true,
          title: 'แจ้งเตือน',
          message: `เลขคำสั่งซื้อไม่ตรงตามช่องทาง (ต้องขึ้นต้นด้วย: ${expected.join(', ')})`,
        })
        return
      }
      // ถ้าบันทึก "ข้อมูลครบ" และช่องทางต้องมีเลขคำสั่งซื้อ → บล็อกเมื่อยังไม่กรอก
      if (targetStatus === 'ลงข้อมูลเสร็จสิ้น' && CHANNELS_SHOW_ORDER_NO.includes(channelCode)) {
        if (!orderNo) {
          setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณากรอกเลขคำสั่งซื้อ' })
          return
        }
      }
    }
    const stockErrors = targetStatus === 'รอลงข้อมูล' ? [] : validateItemsAgainstStock(itemsToSave)
    if (stockErrors.length > 0) {
      setMessageModal({
        open: true,
        title: 'สต๊อกไม่เพียงพอ',
        message: `ไม่สามารถเปิดบิลได้ เนื่องจากสต๊อกไม่พอ\n\n${stockErrors.slice(0, 6).join('\n')}${stockErrors.length > 6 ? '\n...' : ''}`,
      })
      return
    }

    setLoading(true)
    try {
      // คำนวณราคารวมจากรายการสินค้า หรือใช้ราคาที่กรอกเอง
      const calculatedPrice = claimFinancialLocked ? Number(order?.price || 0) : isManualPriceChannel
        ? (formData.price || 0)
        : calculateChargeableItemsTotal(itemsToSave.filter(item => item.product_id), isCondoSubRow)
      
      // คำนวณยอดสุทธิ (เหมือนกับ calculateTotal)
      const discountBahtForSave = claimFinancialLocked ? Number(order?.discount || 0) : getDiscountInBaht(calculatedPrice, formData.discount, discountType)
      let calculatedTotal: number
      // ใช้ยอดเดียวกับหน้าจอ: รวมภาษีแล้ว ไม่บวก VAT เพิ่ม
      calculatedTotal = claimFinancialLocked ? Number(order?.total_amount || 0) : calculatedPrice + (isCurrentBillSelfPickup() && !legacyPickupFinancialLocked ? 0 : formData.shipping_cost) - discountBahtForSave
      
      // ปัดเศษให้เป็น 2 ทศนิยมเพื่อหลีกเลี่ยง floating point error
      calculatedTotal = Math.round(calculatedTotal * 100) / 100
      if (requestDiscountReason && (!formData.channel_code?.trim() || !itemsToSave.some(item => item.product_id)
        || !Number.isFinite(calculatedTotal) || !Number.isFinite(discountBahtForSave) || discountBahtForSave <= 0 || calculatedTotal < 0)) {
        throw new Error('กรุณาเลือกช่องทางและสินค้า พร้อมระบุส่วนลดที่มากกว่า 0 และไม่เกินยอดที่ต้องชำระ ก่อนส่งขออนุมัติ')
      }
      const completionDiscount = targetStatus === 'ลงข้อมูลเสร็จสิ้น' ? await validateDiscountCompletion(itemsToSave) : null
      const skipSlipForZero = !!completionDiscount && maySkipSlip(completionDiscount, calculatedTotal)
      const stageDiscountCompletion = usesDiscountApproval && targetStatus === 'ลงข้อมูลเสร็จสิ้น' && discountBahtForSave > 0

      
      // แก้ไขปัญหา date field - ถ้าเป็น empty string ให้เป็น null
      const paymentDate = formData.payment_date && formData.payment_date.trim() !== '' 
        ? formData.payment_date 
        : null
      const paymentTime = formData.payment_time && formData.payment_time.trim() !== '' 
        ? formData.payment_time 
        : null
      
      // เตรียมข้อมูล billing_details (รวม address parts สำหรับที่อยู่ลูกค้า)
      const selfPickupForSave = isCurrentBillSelfPickup(formData.channel_code)
      const hasAddressParts = !selfPickupForSave && !!(formData.address_line?.trim() || formData.sub_district?.trim() || formData.district?.trim() || formData.province?.trim() || formData.postal_code?.trim() || formData.mobile_phone?.trim())
      // customer_address keeps the latest text entered/pasted by the user.
      // Structured shipping fields remain in billing_details and are the source
      // of truth for the actual waybill address.
      const structuredCustomerAddress = [formData.address_line, formData.sub_district, formData.district, formData.province, formData.postal_code]
        .filter(Boolean).join(' ')
      const customerAddressToSave = selfPickupForSave
        ? ''
        : formData.customer_address?.trim() || structuredCustomerAddress
      const existingBillingDetails: Record<string, unknown> = order?.billing_details && typeof order.billing_details === 'object'
        ? { ...order.billing_details as unknown as Record<string, unknown> }
        : {}
      delete existingBillingDetails.original_customer_address
      const billingDetails = {
        ...existingBillingDetails,
        request_tax_invoice: showTaxInvoice || withholdingRequested,
        withholding_requested: withholdingRequested,
        request_cash_bill: false,
        tax_customer_name: showTaxInvoice ? taxInvoiceData.company_name : null,
        tax_customer_address: showTaxInvoice ? taxInvoiceData.address : null,
        tax_id: showTaxInvoice ? taxInvoiceData.tax_id : null,
        tax_branch: showTaxInvoice ? taxInvoiceData.branch || '00000' : null,
        tax_address: showTaxInvoice ? taxInvoiceData.tax_address : null,
        tax_items: showTaxInvoice ? itemsToSave
          .filter(item => item.product_id && !isCondoSubRow(item) && !(item as { is_free?: boolean }).is_free)
          .map(item => ({
            product_name: item.product_name || '',
            quantity: item.quantity || 1,
            unit_price: item.unit_price || 0,
          })) : [],
        address_line: selfPickupForSave ? null : formData.address_line?.trim() || null,
        sub_district: selfPickupForSave ? null : formData.sub_district?.trim() || null,
        district: selfPickupForSave ? null : formData.district?.trim() || null,
        province: selfPickupForSave ? null : formData.province?.trim() || null,
        postal_code: selfPickupForSave ? null : formData.postal_code?.trim() || null,
        mobile_phone: selfPickupForSave ? null : formData.mobile_phone?.trim() || null,
      }

      if (order && (taxRequestLocked || existingBillingDetails.tax_workflow || existingBillingDetails.account_confirmed_tax)) {
        const fields = ['request_tax_invoice','withholding_requested','tax_customer_name','tax_customer_address','tax_id','tax_branch','tax_address']
        for (const field of fields) {
          if (field in existingBillingDetails) (billingDetails as Record<string,unknown>)[field]=existingBillingDetails[field]
          else delete (billingDetails as Record<string,unknown>)[field]
        }
      }

      // บิลที่บันทึก "ข้อมูลครบ": ช่องทางใน CHANNELS_COMPLETE_TO_VERIFIED → สถานะ "ตรวจสอบแล้ว" โดยตรง
      // ยกเว้น SHOP/SHOPP ที่บังคับอัปโหลดสลิป ต้องคงสถานะไว้จนตรวจ EasySlip เสร็จ
      let statusToSave: OrderStatus = targetStatus
      if (targetStatus === 'ลงข้อมูลเสร็จสิ้น') {
        const channelCode = formData.channel_code?.trim() || ''
        if (skipSlipForZero || (CHANNELS_COMPLETE_TO_VERIFIED.includes(channelCode) && !CHANNELS_SHOW_SLIP_UPLOAD.includes(channelCode))) {
          statusToSave = 'ตรวจสอบแล้ว'
        } else {
          let channelHasSlipVerification = false
          if (formData.payment_method === 'โอน') {
            const { data: bscData, error: bscError } = await supabase
              .from('bank_settings_channels')
              .select('bank_setting_id')
              .eq('channel_code', channelCode)
            if (bscError) {
              channelHasSlipVerification = true
            } else if (bscData && bscData.length > 0) {
              const ids = bscData.map((r: { bank_setting_id: string }) => r.bank_setting_id)
              const { data: activeBank } = await supabase
                .from('bank_settings')
                .select('id')
                .in('id', ids)
                .eq('is_active', true)
                .limit(1)
              channelHasSlipVerification = !!(activeBank && activeBank.length > 0)
            }
          }
          if (!channelHasSlipVerification) {
            statusToSave = 'ตรวจสอบแล้ว'
          }
        }
      }

      const channelCodeForSave = formData.channel_code?.trim() || ''
      if (statusToSave === 'ตรวจสอบแล้ว') {
        // เส้นทางสถานะยึดตามเจ้าของบิล (admin_user) ไม่ใช่คนที่กดบันทึก —
        // บิลที่ถูกตีกลับมาแก้ต้องวิ่งกลับเข้าคิวเดิม แม้ผู้แก้จะเป็นคนละคนกับผู้เปิดบิล
        const ownerKey = order ? order.admin_user : user.username || user.email
        const ownerRole = await fetchOrderOwnerSalesRole(supabase, ownerKey)
        if (channelCodeForSave === 'PUMP') {
          statusToSave = computePostSlipVerificationStatus(
            ownerRole,
            channelCodeForSave,
            requiresConfirmDesign,
            { fallbackNonPumpNonSales: 'ตรวจสอบแล้ว' },
          ) as typeof statusToSave
        } else if (
          channelCodeForSave.toUpperCase() !== 'WY'
          && ownerRole === 'sales-tr'
          && !nonPumpDesignChecked(requiresConfirmDesign)
        ) {
          statusToSave = 'รอตรวจคำสั่งซื้อ'
        }
      }

      if (marketplaceCorrectionMode && targetStatus === 'รอลงข้อมูล') statusToSave = 'ลงข้อมูลผิด'

      const { address_line: _al, sub_district: _sd, district: _d, province: _p, postal_code: _pc, mobile_phone: _mp, scheduled_pickup_at: _spForm, ...formDataForDb } = formData
      const currentUserName = user.username || user.email
      const orderData = {
        ...formDataForDb,
        // คงคอลัมน์ TEXT เดิมไว้สำหรับหน้ารายละเอียด/รายงานเก่า; ตารางเชื่อมเป็น source of truth
        promotion: selectedPromotionIds
          .map((id) => promotions.find((promotion) => promotion.id === id)?.name)
          .filter(Boolean)
          .join(', ') || (order?.prebill_price_locked ? order.promotion : null),
        shipping_cost: claimFinancialLocked ? Number(order?.shipping_cost || 0) : selfPickupForSave && !legacyPickupFinancialLocked ? 0 : formData.shipping_cost,
        fulfillment_method: selfPickupForSave ? 'self_pickup' : 'shipping',
        // ช่องทางรับสินค้าเองต้องไม่มีเลขพัสดุ แม้บิลเก่าจะเคยมีค่าค้างอยู่
        channel_order_no: marketplaceOrderNumberLocked ? order?.channel_order_no : formDataForDb.channel_order_no,
        tracking_number: isCurrentBillSelfPickup(channelCodeForSave) ? null : formDataForDb.tracking_number,
        requires_confirm_design: requiresConfirmDesign,
        customer_address: customerAddressToSave,
        price: calculatedPrice,
        discount: discountBahtForSave,
        total_amount: calculatedTotal,
        payment_date: paymentDate,
        payment_time: paymentTime,
        status: stageDiscountCompletion ? 'รอลงข้อมูล' as OrderStatus : statusToSave,
        entry_date: new Date().toISOString().slice(0, 10),
        billing_details: (showTaxInvoice || hasAddressParts || Object.keys(existingBillingDetails).length > 0) ? billingDetails : null,
        scheduled_pickup_at: selfPickupForSave && formData.scheduled_pickup_at?.trim()
          ? new Date(formData.scheduled_pickup_at.trim()).toISOString()
          : null,
      }

      let orderId: string
      let reusedApprovedPayment = false
      let currentBillNo: string | null = null
      let marketplaceItemsToSave: Record<string, unknown>[] = []
      if (order?.source_marketplace_order_id) {
        // Save header + items atomically below; setting review status here would lock item writes.
        orderId = order.id
        currentBillNo = order.bill_no || null
      } else if (order) {
        // แก้ไขบิล: คง admin_user (ผู้สร้างบิล) ไว้ตามเดิม — บันทึกเฉพาะผู้แก้ไขล่าสุด
        const { data: updatedOrder, error } = await supabase
          .from('or_orders')
          .update({ ...orderData, last_edited_by: currentUserName })
          .eq('id', order.id)
          .select('status')
          .single()
        if (error) throw error
        reusedApprovedPayment = statusToSave === 'ลงข้อมูลเสร็จสิ้น'
          && ['รอตรวจคำสั่งซื้อ', 'ตรวจสอบแล้ว', 'ไม่ต้องออกแบบ'].includes(updatedOrder.status)
        orderId = order.id
        currentBillNo = order.bill_no || null
      } else {
        // New order (no Create Bill yet): generate bill_no and insert
        const billNo = await generateBillNo(formData.channel_code)
        const { data, error } = await supabase
          .from('or_orders')
          .insert({ ...orderData, admin_user: currentUserName, bill_no: billNo })
          .select()
          .single()
        if (error) throw error
        orderId = data.id
        currentBillNo = data.bill_no || billNo
      }

      // Save order items
      console.log('All items before filtering:', itemsToSave)
      console.log('Items with product_id:', itemsToSave.filter(item => item.product_id))
      
      if (itemsToSave.length > 0) {
        // กรองเฉพาะรายการที่มี product_id และเตรียมข้อมูล
        let nextItemSequence = Math.max(0, ...itemsToSave.map(item => itemUidSequence(item.item_uid) || 0))
        const itemsToInsert = itemsToSave
          .filter((item, idx) => {
            if (!item.product_id) {
              console.warn(`Item at index ${idx} missing product_id:`, {
                product_name: item.product_name,
                product_id: item.product_id,
                full_item: item
              })
              return false
            }
            return true
          })
          .map((item, index) => {
            // รักษา UID เดิม; จัดลำดับแยกด้วย sort_order (RPC จัดสรร UID ใหม่อย่าง atomic)
            const itemUid = item.item_uid || (currentBillNo ? `${currentBillNo}-${++nextItemSequence}` : `${formData.channel_code}-${Date.now()}-${index}-${Math.random().toString(36).substring(2, 9)}`)
            
            return {
              id: item.id || crypto.randomUUID(),
              order_id: orderId,
              item_uid: itemUid,
              ...(order?.source_marketplace_order_id ? { source_mp_order_item_id: item.source_mp_order_item_id || null } : {}),
              sort_order: index + 1,
              product_id: item.product_id!,
              product_name: item.product_name || '',
              quantity: item.quantity || 1,
              is_detail_row: isCondoSubRow(item),
              parent_item_id: isCondoSubRow(item) ? (item.parent_item_id || null) : null,
              unit_price: isCondoSubRow(item) || (item as { is_free?: boolean }).is_free ? 0 : (item.unit_price || 0),
              ink_color: item.ink_color || null,
              product_type: item.product_type || 'ชั้น1',
              cartoon_pattern: item.cartoon_pattern || null,
              line_pattern: item.line_pattern || null,
              font: item.font || null,
              line_1: item.line_1 || null,
              line_2: item.line_2 || null,
              line_3: item.line_3 || null,
              no_name_line: !!(item as { no_name_line?: boolean }).no_name_line,
              is_free: !!(item as { is_free?: boolean }).is_free,
              notes: item.notes || null,
              file_attachment: item.file_attachment || null,
              attachment_name: item.attachment_name?.trim() || null,
            }
          })
        
        console.log('Items to insert:', itemsToInsert.length, itemsToInsert)
        console.log('Total items:', items.length)
        console.log('Items with product_id:', items.filter(item => item.product_id).length)
        
        // บันทึกรายการสินค้า
        if (itemsToInsert.length > 0) {
          if (order?.source_marketplace_order_id) marketplaceItemsToSave = itemsToInsert
          const { error: itemsError } = order?.source_marketplace_order_id
            ? { error: null }
            : await saveReservationOrderItems(orderId, itemsToInsert)
          if (itemsError) {
            console.error('Error inserting order items:', itemsError)
            console.error('Items that failed to insert:', itemsToInsert)
            throw new Error(`ไม่สามารถบันทึกรายการสินค้าได้: ${itemsError.message}`)
          }
          
          console.log('Successfully saved order items')
        } else {
          console.warn('No items to insert - all items are missing product_id')
          console.warn('All items:', items)
          // แจ้งเตือนเฉพาะ "ข้อมูลครบ" — "รอลงข้อมูล" ไม่ต้องบังคับมีสินค้า
          if (targetStatus !== 'รอลงข้อมูล') {
            const itemsWithoutProductId = items.map((item, idx) => ({
              index: idx,
              product_name: item.product_name,
              product_id: item.product_id,
              has_product_name: !!item.product_name,
              has_product_id: !!item.product_id
            }))
            console.warn('Items without product_id:', itemsWithoutProductId)
            setMessageModal({ open: true, title: 'ไม่มีรายการสินค้า', message: order?.source_marketplace_order_id ? 'กรุณาตรวจสอบ SKU ต้นทาง' : 'กรุณาเลือกสินค้าก่อนบันทึก' })
          }
        }
      } else {
        if (order && !order.source_marketplace_order_id) {
          const result = await saveReservationOrderItems(orderId, [])
          if (result.error) throw result.error
        }
        console.warn('No items in the form')
        // แจ้งเตือนเฉพาะ "ข้อมูลครบ" — "รอลงข้อมูล" ไม่ต้องบังคับมีสินค้า
        if (targetStatus !== 'รอลงข้อมูล') {
          setMessageModal({ open: true, title: 'ไม่มีรายการสินค้า', message: 'กรุณาเพิ่มรายการสินค้าก่อนบันทึก' })
        }
      }

      if (order?.source_marketplace_order_id) {
        const { data: savedStatus, error: marketplaceSaveError } = await supabase.rpc('rpc_save_marketplace_bill', {
          p_order_id: orderId,
          p_order_data: marketplaceCorrectionMode ? {
            status: statusToSave, last_edited_by: currentUserName,
            ...(reviewErrorFields?.tracking_number ? { tracking_number: orderData.tracking_number } : {}),
            ...(reviewErrorFields?.express_receipt_number ? { express_receipt_number: orderData.express_receipt_number } : {}),
          } : { ...orderData, last_edited_by: currentUserName },
          p_items: marketplaceCorrectionMode ? marketplaceItemsToSave.map((item, index) => {
            const original = marketplaceOriginalItems.current.find((row) => row.id === item.id)
            if (!original) throw new Error('ไม่สามารถเพิ่มรายการสินค้าในบิล Marketplace ที่ลงข้อมูลผิดได้')
            return preserveUnflaggedMarketplaceFields(original, item, reviewErrorFieldsByItem?.[index], reviewErrorFields)
          }) : marketplaceItemsToSave,
        })
        if (marketplaceSaveError) throw marketplaceSaveError
        reusedApprovedPayment = statusToSave === 'ลงข้อมูลเสร็จสิ้น'
          && ['รอตรวจคำสั่งซื้อ', 'ตรวจสอบแล้ว', 'ไม่ต้องออกแบบ'].includes(String(savedStatus))
      }

      if (!marketplaceCorrectionMode) {
      // บันทึกโปรโมชั่นหลายรายการที่เลือกเป็นข้อมูลปัจจุบันของบิล
      const selectedPromotions = selectedPromotionIds
        .map((id) => promotions.find((promotion) => promotion.id === id))
        .filter(Boolean) as PromotionDefinition[]
      const promotionResultsForSave = getPromotionEvaluations(itemsToSave)
      const { error: clearPromotionLinksError } = await supabase
        .from('or_order_promotions')
        .delete()
        .eq('order_id', orderId)
      if (clearPromotionLinksError) throw clearPromotionLinksError
      if (selectedPromotions.length > 0) {
        const { error: promotionLinksError } = await supabase.from('or_order_promotions').insert(
          selectedPromotions.map((promotion) => ({
            order_id: orderId,
            promotion_id: promotion.id,
            promotion_name_snapshot: promotion.name,
            promotion_version: Number(promotion.version || 1),
            rule_snapshot: promotion,
            application_count: promotionApplicationCounts[promotion.id] || 1,
            selected_by: currentUserName,
          })),
        )
        if (promotionLinksError) throw promotionLinksError
      }

      // Audit เป็น append-only เฉพาะตอนยืนยันข้อมูลครบ เพื่อดูย้อนหลังแม้กติกาจะถูกแก้ภายหลัง
      if (targetStatus === 'ลงข้อมูลเสร็จสิ้น' && selectedPromotions.length > 0) {
        const snapshotItems = promotionItems(itemsToSave)
        const resultById = new Map(promotionResultsForSave.map((result) => [result.promotion_id, result]))
        const { error: promotionAuditError } = await supabase.from('or_promotion_audits').insert(
          selectedPromotions.map((promotion) => {
            const result = resultById.get(promotion.id)
            return {
              order_id: orderId,
              bill_no: currentBillNo || order?.bill_no || '-',
              channel_code: channelCodeForSave,
              order_admin_user: order?.admin_user || currentUserName,
              promotion_id: promotion.id,
              promotion_name: promotion.name,
              promotion_version: Number(promotion.version || 1),
              validation_status: !result?.checked ? 'not_checked' : result.passed ? 'passed' : 'failed',
              validation_messages: result?.messages || [],
              expected_discount: result?.expected_discount || 0,
              expected_total_discount: totalPromotionDiscount(promotionResultsForSave),
              actual_total_discount: discountBahtForSave,
              application_count: result?.application_count || 0,
              rule_snapshot: promotion,
              order_snapshot: { price: calculatedPrice, shipping_cost: formData.shipping_cost, discount: discountBahtForSave, items: snapshotItems },
              override_reason: null,
              evaluated_by: currentUserName,
            }
          }),
        )
        if (promotionAuditError) throw promotionAuditError
      }

      }

      if (requestDiscountReason) {
        const { error: requestError } = await supabase.rpc('rpc_request_sales_discount', { p_order_id: orderId, p_reason: requestDiscountReason })
        if (requestError) throw requestError
        setDiscountRequestOpen(false)
        window.dispatchEvent(new CustomEvent('discount-approval-refresh'))
        setVerificationModal({ type: 'save_success', accountMatch: null, bankCodeMatch: null, amountStatus: 'match',
          orderId, orderAmount: calculateWithholding(calculatedTotal,withholdingRequested,order?.billing_details?.vat_rate ?? 7).receivable, totalAmount: 0, errors: [], validationErrors: [],
          statusMessage: 'บันทึกบิลและส่งขออนุมัติส่วนลดแล้ว รอ superadmin พิจารณาที่ ออเดอร์ → อนุมัติส่วนลด' })
        return
      }
      // Discounted bills stay drafts until header, lines and promotion links are all saved.
      if (stageDiscountCompletion) {
        const { data: finalized, error: finalizeError } = await supabase.from('or_orders').update({ status: statusToSave }).eq('id', orderId).select('status,payment_not_required').single()
        if (finalizeError) throw finalizeError
        if (skipSlipForZero && !finalized.payment_not_required) throw new Error('ไม่สามารถยืนยันสิทธิ์บิลที่ไม่ต้องชำระเงินได้')
      }

      // ถ้าเป็น "ลงข้อมูลเสร็จสิ้น" ให้ตรวจสอบสลิป (เฉพาะเมื่อช่องทางมีในข้อมูลธนาคารสำหรับตรวจสลิป)
      // ช่องทางใน CHANNELS_COMPLETE_TO_VERIFIED บันทึกเป็น "ตรวจสอบแล้ว" แล้ว — ไม่ต้องรันตรวจสลิป
      // ยกเว้น SHOP/SHOPP ที่บังคับอัปโหลดสลิปและต้องนำข้อมูลเข้า EasySlip
      if (targetStatus === 'ลงข้อมูลเสร็จสิ้น' && !skipSlipForZero) {
        const channelCodeForVerify = formData.channel_code?.trim() || ''
        if (CHANNELS_COMPLETE_TO_VERIFIED.includes(channelCodeForVerify) && !CHANNELS_SHOW_SLIP_UPLOAD.includes(channelCodeForVerify)) {
          // ข้ามการตรวจสลิป — สถานะถูกบันทึกเป็น "ตรวจสอบแล้ว" แล้วใน handleSubmitInternal
        } else {
        const originalStatus = order?.status
        let channelHasSlipVerification = false
        if (formData.payment_method === 'โอน') {
          const channelCode = channelCodeForVerify
          const { data: bscData, error: bscError } = await supabase
            .from('bank_settings_channels')
            .select('bank_setting_id')
            .eq('channel_code', channelCode)
          if (bscError) {
            channelHasSlipVerification = true // fail secure
          } else if (bscData && bscData.length > 0) {
            const ids = bscData.map((r: { bank_setting_id: string }) => r.bank_setting_id)
            const { data: activeBank } = await supabase
              .from('bank_settings')
              .select('id')
              .in('id', ids)
              .eq('is_active', true)
              .limit(1)
            channelHasSlipVerification = !!(activeBank && activeBank.length > 0)
          }
        }

        if (channelHasSlipVerification && !reusedApprovedPayment) {
          const shouldVerifySlips =
            uploadedSlipPaths.length > 0 ||
            originalStatus === 'ลงข้อมูลผิด' ||
            originalStatus === 'ตรวจสอบไม่ผ่าน'

          if (shouldVerifySlips) {
            // ใช้เฉพาะ uploadedSlipPaths (การอัพปัจจุบัน) — ไม่ fallback โหลดจาก storage เพื่อไม่ให้ไปดึงสลิปเก่า
            const slipsToVerify = uploadedSlipPaths

            if (slipsToVerify.length > 0) {
              try {
                await verifyUploadedSlips(orderId, slipsToVerify, calculateWithholding(calculatedTotal, withholdingRequested, order?.billing_details?.vat_rate ?? 7).receivable)
                // หลังแสดงผลตรวจสลิป โหลด path กลับมา (ตัด path ที่ถูกลบแล้วถ้ามี orderId)
                if (currentBillNo) await loadSlipImages(currentBillNo, orderId)
                return
              } catch (error: any) {
                console.error('Error verifying slips:', error)
                setMessageModal({ open: true, title: 'ตรวจสอบสลิปไม่สำเร็จ', message: error.message })
                onSave()
                return
              }
            } else {
              // ถ้าไม่มีสลิปเลย แต่บิลอยู่ในสถานะ "ลงข้อมูลผิด" หรือ "ตรวจสอบไม่ผ่าน"
              // ให้แจ้งเตือนและย้ายไปสถานะ "ตรวจสอบไม่ผ่าน"
              if (originalStatus === 'ลงข้อมูลผิด' || originalStatus === 'ตรวจสอบไม่ผ่าน') {
                const { error: updateError } = await supabase.rpc('or_apply_payment_review_status', { p_order_id: orderId, p_status: 'ตรวจสอบไม่ผ่าน', p_source: 'easyslip' })

                if (updateError) {
                  console.error('Error updating order status:', updateError)
                  setMessageModal({
                    open: true,
                    title: 'เกิดข้อผิดพลาด',
                    message: 'เกิดข้อผิดพลาดในการอัพเดตสถานะออเดอร์: ' + updateError.message,
                  })
                } else {
                  setMessageModal({
                    open: true,
                    title: 'แจ้งเตือน',
                    message: 'ไม่พบสลิปโอนเงิน บิลถูกย้ายไปเมนู "ตรวจสอบไม่ผ่าน" กรุณาอัพโหลดสลิปโอนเงิน',
                  })
                  onSave()
                  return
                }
              }
            }
          }
        }
        }
      }

      const statusText = targetStatus === 'ลงข้อมูลเสร็จสิ้น'
        ? 'บันทึกข้อมูลครบ'
        : targetStatus === 'รอลงข้อมูล'
          ? marketplaceCorrectionMode ? 'บันทึกการแก้ไข (ลงข้อมูลผิด)' : 'บันทึก (รอลงข้อมูล)'
          : 'บันทึกการแก้ไข'
      const successMessage = skipSlipForZero ? 'ไม่ต้องชำระเงิน — ส่วนลดอนุมัติแล้ว บันทึกข้อมูลครบสำเร็จ' : order ? `อัปเดตข้อมูลสำเร็จ (${statusText})` : `บันทึกสำเร็จ! (${statusText})`

      // โหลดรูปสลิปกลับมา (ถ้ามี bill_no) — ส่ง orderId เพื่อตัด path ที่ถูกลบแล้ว
      if (currentBillNo) {
        console.log('[บันทึกออเดอร์] โหลดรูปสลิปกลับมาสำหรับ bill_no:', currentBillNo)
        await loadSlipImages(currentBillNo, orderId)
      } else {
        if (uploadedSlipPaths.length > 0) {
          setUploadedSlipPaths([])
        }
      }

      // แจ้ง Sidebar ให้อัปเดตตัวเลขเมนูทันที
      window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))

      // แสดงผลด้วย VerificationResultModal แทน alert (localhost)
      setVerificationModal({
        type: 'save_success',
        accountMatch: null,
        bankCodeMatch: null,
        amountStatus: 'match',
        orderAmount: 0,
        totalAmount: 0,
        errors: [],
        validationErrors: [],
        statusMessage: successMessage,
      })
    } catch (error: any) {
      console.error('Error saving order:', error)
      setMessageModal({ open: true, title: 'บันทึกไม่สำเร็จ', message: error.message })
    } finally {
      setLoading(false)
    }
  }

  // ฟังก์ชันตรวจสอบสลิปที่อัพโหลดไว้ (ใช้ระบบใหม่)
  async function verifyUploadedSlips(orderId: string, slipStoragePaths: string[], orderAmount: number) {
    try {
      // Get order data including status
      const { data: orderData, error: orderError } = await supabase
        .from('or_orders')
        .select('channel_code, status, total_amount, billing_details')
        .eq('id', orderId)
        .single()

      if (orderError || !orderData) {
        throw new Error('ไม่พบข้อมูลออเดอร์: ' + (orderError?.message || 'Unknown error'))
      }

      // ถ้ารายการอยู่ที่ "ตรวจสอบแล้ว" และยอดเงินเท่าเดิม ไม่ต้องตรวจสอบซ้ำ
      if (orderData.status === 'ตรวจสอบแล้ว' && 
          orderData.total_amount && 
          Math.abs(orderReceivable(orderData) - orderAmount) < 0.01) {
        console.log('[Verify Slips] Order already verified with same amount, skipping verification')
        return
      }

      const channelCode = orderData.channel_code

      // Get bank settings for this channel
      // First, get bank_setting_ids for this channel
      const { data: bankChannelsData, error: bankChannelsError } = await supabase
        .from('bank_settings_channels')
        .select('bank_setting_id')
        .eq('channel_code', channelCode)

      if (bankChannelsError) {
        console.error('[Verify Slips] Error loading bank settings channels:', bankChannelsError)
      }

      // Find active bank setting for this channel
      let bankAccount: string | undefined
      let bankCode: string | undefined

      if (bankChannelsData && bankChannelsData.length > 0) {
        // Get bank_setting_ids
        const bankSettingIds = bankChannelsData.map((bsc: any) => bsc.bank_setting_id)

        // Load bank settings
        const { data: bankSettingsData, error: bankError } = await supabase
          .from('bank_settings')
          .select('account_number, bank_code, account_name, is_active')
          .in('id', bankSettingIds)
          .eq('is_active', true)
          .limit(1)

        if (bankError) {
          console.error('[Verify Slips] Error loading bank settings:', bankError)
        } else if (bankSettingsData && bankSettingsData.length > 0) {
          bankAccount = bankSettingsData[0].account_number
          bankCode = bankSettingsData[0].bank_code
        }
      }

      // Fallback: if no channel-specific bank setting, use any active bank setting
      if (!bankAccount && bankSettings.length > 0) {
        const activeBankSettings = bankSettings.filter(b => b.is_active)
        if (activeBankSettings.length > 0) {
          bankAccount = activeBankSettings[0].account_number
          bankCode = activeBankSettings[0].bank_code
        }
      }

      if (!bankAccount) {
        console.warn('[Verify Slips] No active bank settings found for channel:', channelCode)
      }

      console.log(`[Verify Slips] Starting verification for ${slipStoragePaths.length} slip(s)`)
      console.log(`[Verify Slips] Channel: ${channelCode}`)
      console.log(`[Verify Slips] Expected amount: ${orderAmount}`)
      console.log(`[Verify Slips] Bank account: ${bankAccount}, Bank code: ${bankCode}`)

      // Verify slips using new API
      const results = await verifyMultipleSlipsFromStorage(
        slipStoragePaths,
        orderAmount,
        bankAccount,
        bankCode
      )

      // Log all results for debugging
      console.log('[Verify Slips] All verification results:', results)
      results.forEach((result, index) => {
        console.log(`[Verify Slips] Result ${index + 1}:`, {
          success: result.success,
          amount: result.amount,
          error: result.error,
          hasEasyslipResponse: !!result.easyslipResponse,
          easyslipResponseKeys: result.easyslipResponse ? Object.keys(result.easyslipResponse) : [],
        })
      })

      // Convert storage paths to URLs for saving (needed for logs)
      const slipUrls = slipStoragePaths.map(storagePath => {
        const [bucket, ...pathParts] = storagePath.split('/')
        const filePath = pathParts.join('/')
        const { data: urlData } = supabase.storage
          .from(bucket)
          .getPublicUrl(filePath)
        return urlData.publicUrl
      })

      const verifiedBy = user?.id || null

      // ระบบป้องกันสลิปซ้ำ: สลิปถือว่าซ้ำเมื่อพบในออเดอร์อื่นที่สถานะ "ไม่ใช่" ต่อไปนี้ (สถานะที่ไม่นับว่าซ้ำ: รอลงข้อมูล, ลงข้อมูลผิด, ตรวจสอบไม่ผ่าน)
      const SLIP_NOT_USED_STATUSES = ['รอลงข้อมูล', 'ลงข้อมูลผิด', 'ตรวจสอบไม่ผ่าน', 'ยกเลิก'] as const
      const isSlipUsedByOrder = (status: string | null | undefined) =>
        status != null && !SLIP_NOT_USED_STATUSES.includes(status as any)

      const duplicateCheckPromises = results.map(async (r: any) => {
        if (!r.easyslipResponse || r.amount === undefined) {
          return { isDuplicate: false, duplicateOrderId: null }
        }
        
        const transRef = r.easyslipResponse?.data?.transRef
        const amount = r.amount
        const date = r.easyslipResponse?.data?.date
        
        // Check by transRef first (most reliable)
        if (transRef) {
          const { data: duplicateByRef } = await supabase
            .from('ac_verified_slips')
            .select('order_id, or_orders(status)')
            .eq('easyslip_trans_ref', transRef)
            .eq('is_deleted', false)
            .neq('order_id', orderId)
          
          const verifiedDuplicate = (duplicateByRef || []).find(
            (row: any) => isSlipUsedByOrder(row.or_orders?.status)
          )
          if (verifiedDuplicate) {
            return { isDuplicate: true, duplicateOrderId: verifiedDuplicate.order_id }
          }
        }
        
        // Check by amount + date combination (fallback)
        if (amount && date) {
          const { data: duplicateByAmountDate } = await supabase
            .from('ac_verified_slips')
            .select('order_id, or_orders(status)')
            .eq('verified_amount', amount)
            .eq('easyslip_date', date)
            .eq('is_deleted', false)
            .neq('order_id', orderId)
          
          const verifiedDuplicate = (duplicateByAmountDate || []).find(
            (row: any) => isSlipUsedByOrder(row.or_orders?.status)
          )
          if (verifiedDuplicate) {
            return { isDuplicate: true, duplicateOrderId: verifiedDuplicate.order_id }
          }
        }
        
        return { isDuplicate: false, duplicateOrderId: null }
      })
      
      const duplicateChecks = await Promise.all(duplicateCheckPromises)

      // Save verification logs FIRST (for all attempts, success & failure)
      // This must be done before throwing errors, so we don't lose the data
      const logsToInsert = results.map((r: any, idx) => {
        const duplicateCheck = duplicateChecks[idx]
        const isDuplicate = duplicateCheck.isDuplicate
        
        // Combine error, message, and validationErrors for better logging
        let errorMessage = r.error || null
        if (isDuplicate) {
          errorMessage = 'สลิปซ้ำ (พบในออเดอร์อื่น)'
        } else if (!errorMessage && r.validationErrors && r.validationErrors.length > 0) {
          // If validation errors exist, use them
          errorMessage = r.validationErrors.join(', ')
        } else if (!errorMessage && r.message && !r.success) {
          // If no error but has message and failed, use message
          errorMessage = r.message
        }
        
        return {
          order_id: orderId,
          slip_image_url: slipUrls[idx],
          slip_storage_path: slipStoragePaths[idx],
          verified_by: verifiedBy,
          status: (r.success && !isDuplicate) ? 'passed' : 'failed',
          verified_amount: r.amount || 0,
          error: errorMessage,
          easyslip_response: r.easyslipResponse || null,
        }
      })

      // Log what we're about to insert
      console.log('[Verify Slips] Logs to insert:', logsToInsert.map((log, idx) => ({
        index: idx + 1,
        status: log.status,
        hasEasyslipResponse: !!log.easyslip_response,
        easyslipResponseType: log.easyslip_response ? typeof log.easyslip_response : 'null',
        easyslipResponseKeys: log.easyslip_response && typeof log.easyslip_response === 'object' 
          ? Object.keys(log.easyslip_response) 
          : [],
        error: log.error,
      })))

      if (logsToInsert.length > 0) {
        const { data: insertedLogs, error: logError } = await supabase
          .from('ac_slip_verification_logs')
          .insert(logsToInsert)
          .select()

        if (logError) {
          console.error('[Verify Slips] Error inserting verification logs:', logError)
        } else {
          console.log('[Verify Slips] Successfully inserted logs:', insertedLogs?.length || 0, 'records')
        }
      }

      // ดึงยอดจากผลตรวจ — รองรับ amount เป็น string จาก API และ fallback จาก easyslipResponse
      const getSlipAmount = (r: any): number => {
        const raw = r?.amount ?? r?.easyslipResponse?.data?.amount?.amount ?? r?.data?.amount?.amount
        if (raw == null || raw === '') return 0
        const n = Number(raw)
        return Number.isFinite(n) ? n : 0
      }

      // ยอดรวมจากผลตรวจรอบนี้ (ใช้ชั่วคราวสำหรับ build slipsToInsert; หลัง insert จะ query จาก ac_verified_slips)
      let totalFromSlips = results.reduce((sum, r) => sum + getSlipAmount(r), 0)
      const isMultiSlip = slipStoragePaths.length > 1
      const totalAmountMatchesOrder = Math.abs(totalFromSlips - orderAmount) <= 0.01

      if (isMultiSlip) {
        console.log('[Verify Slips] Multi-slip total:', {
          perSlipAmounts: results.map((r, i) => ({ slip: i + 1, amount: getSlipAmount(r), raw: (r as any).amount })),
          totalFromSlips,
          orderAmount,
          match: totalAmountMatchesOrder,
        })
      }

      let totalAmount = 0
      const errors: string[] = []
      const successfulVerifications: number[] = []
      const validationErrors: string[] = []
      let allAccountNameMatch = true
      let allBankCodeMatch = true

      results.forEach((result, index) => {
        const duplicateCheck = duplicateChecks[index]
        const isDuplicate = duplicateCheck.isDuplicate
        
        // If duplicate, treat as failed แต่ยังใช้ผลตรวจเลขบัญชี/สาขา/ยอดจาก API ได้ (สลิปซ้ำไม่ได้แปลว่าไม่ตรง)
        if (isDuplicate) {
          errors.push(`สลิป ${index + 1}: สลิปซ้ำ (พบในออเดอร์อื่น)`)
          if (result.accountNameMatch === false) allAccountNameMatch = false
          if (result.bankCodeMatch === false) allBankCodeMatch = false
        } else if (result.success) {
          totalAmount += getSlipAmount(result)
          successfulVerifications.push(index + 1)
          
          // Track account name and bank code matches
          if (result.accountNameMatch === false) {
            allAccountNameMatch = false
          }
          if (result.bankCodeMatch === false) {
            allBankCodeMatch = false
          }
          
          // กรณีหลายสลิป: ไม่เอา "ยอดเงินไม่ตรง" ต่อใบมาเป็น validation error — ใช้ผลรวมเทียบทีเดียว
          if (result.validationErrors && Array.isArray(result.validationErrors) && result.validationErrors.length > 0) {
            const errs = isMultiSlip
              ? result.validationErrors.filter((err: string) => !/ยอดเงิน|amount/i.test(err))
              : result.validationErrors
            if (errs.length > 0) {
              validationErrors.push(...errs.map((err: string) => `สลิป ${index + 1}: ${err}`))
            }
          } else if (result.error && result.error.includes('ไม่ตรง') && !isMultiSlip) {
            validationErrors.push(`สลิป ${index + 1}: ${result.error}`)
          }
        } else {
          const rawError = result.error || result.message || 'การตรวจสอบล้มเหลว'
          let friendlyError: string
          if (/application_expired/i.test(rawError)) {
            friendlyError = 'แพคเกจหมดอายุ หรือ โคต้าหมด'
          } else if (/slip_not_found|not_found|อ่านข้อมูลไม่ได้/i.test(rawError)) {
            friendlyError = 'ระบบอ่านข้อมูลสลิปจากรูปนี้ไม่ได้\n(รูปอาจไม่ชัด ไม่ใช่สลิปที่รองรับ หรือไฟล์เสีย)\nกรุณาตรวจสอบรูปหรืออัพโหลดใหม่'
          } else {
            friendlyError = rawError
          }
          errors.push(`สลิป ${index + 1}: ${friendlyError}`)
          // ใช้ค่าจริงจาก EasySlip — ไม่บังคับให้เลขบัญชี/สาขาเป็นไม่ตรงเมื่อสลิป fail (เช่น แค่ยอดเกิน)
          if (result.accountNameMatch === false) allAccountNameMatch = false
          if (result.bankCodeMatch === false) allBankCodeMatch = false
        }
      })

      // กรณีหลายสลิปและผลรวมไม่ตรงยอดออเดอร์: เพิ่มข้อความสำหรับ modal
      if (isMultiSlip && !totalAmountMatchesOrder && totalFromSlips > 0) {
        validationErrors.push(
          totalFromSlips < orderAmount
            ? `ยอดรวมสลิป (฿${totalFromSlips.toLocaleString()}) ไม่พอ ยอดออเดอร์ (฿${orderAmount.toLocaleString()})`
            : `ยอดรวมสลิป (฿${totalFromSlips.toLocaleString()}) เกิน ยอดออเดอร์ (฿${orderAmount.toLocaleString()})`
        )
      }

      // Save ALL EasySlip responses to ac_verified_slips FIRST (before validation)
      // กรณีหลายสลิป: ยอดเงินใช้ผลรวมเทียบกับยอดออเดอร์ — เลขบัญชี/สาขาต้องตรงทุกใบ
      const slipsToInsert = results
        .map((r: any, idx) => {
          // Skip if no EasySlip response (ไม่มีข้อมูลจาก API) หรือดึงยอดไม่ได้
          const slipAmount = getSlipAmount(r)
          if (!r.easyslipResponse && slipAmount === 0) {
            return null
          }
          
          const duplicateCheck = duplicateChecks[idx]
          const isDuplicate = duplicateCheck.isDuplicate
          
          // Determine validation status
          let validationStatus: 'pending' | 'passed' | 'failed' = 'pending'
          const slipValidationErrors: string[] = []
          
          // Add duplicate error if found
          if (isDuplicate) {
            slipValidationErrors.push(`สลิปซ้ำ (พบในออเดอร์อื่น)`)
            validationStatus = 'failed'
          } else if (r.success === true) {
            // กรณีหลายสลิป: ผ่านต่อใบเมื่อไม่มี error อื่น (ยอดใช้ผลรวมเช็คแยก)
            if (isMultiSlip) {
              const nonAmountErrors = (r.validationErrors && Array.isArray(r.validationErrors))
                ? r.validationErrors.filter((err: string) => !/ยอดเงิน|amount/i.test(err))
                : []
              if (nonAmountErrors.length > 0) {
                slipValidationErrors.push(...nonAmountErrors)
                validationStatus = 'failed'
              } else {
                validationStatus = totalAmountMatchesOrder ? 'passed' : 'failed'
              }
            } else {
              validationStatus = 'passed'
            }
          } else if (r.success === false) {
            validationStatus = 'failed'
            // กรณีหลายสลิป: ไม่เก็บ error เรื่องยอดเงินต่อใบ
            if (r.validationErrors && Array.isArray(r.validationErrors)) {
              const errs = isMultiSlip
                ? r.validationErrors.filter((err: string) => !/ยอดเงิน|amount/i.test(err))
                : r.validationErrors
              slipValidationErrors.push(...errs)
            }
            if (slipValidationErrors.length === 0 && r.error && !/ยอดเงิน|amount/i.test(r.error)) {
              slipValidationErrors.push(r.error)
            } else if (slipValidationErrors.length === 0 && r.message && !r.success && !/ยอดเงิน|amount/i.test(r.message)) {
              slipValidationErrors.push(r.message)
            }
          }
          
          // กรณีหลายสลิป: amount_match = ผลรวมตรงกับยอดออเดอร์หรือไม่ (ทุกใบใช้ค่าเดียวกัน)
          const amountMatchValue = isMultiSlip ? totalAmountMatchesOrder : (r.amountMatch !== undefined ? r.amountMatch : null)
          
          return {
            order_id: orderId,
            slip_image_url: slipUrls[idx],
            slip_storage_path: slipStoragePaths[idx] || null,
            verified_amount: slipAmount,
            verified_by: verifiedBy,
            easyslip_response: r.easyslipResponse || null,
            easyslip_trans_ref: r.easyslipResponse?.data?.transRef || null,
            easyslip_date: r.easyslipResponse?.data?.date || null,
            easyslip_receiver_bank_id: r.easyslipResponse?.data?.receiver?.bank?.id || null,
            easyslip_receiver_account: r.easyslipResponse?.data?.receiver?.account?.bank?.account || null,
            // Validation status fields
            is_validated: r.success !== undefined || isDuplicate,
            validation_status: validationStatus,
            validation_errors: slipValidationErrors.length > 0 ? slipValidationErrors : null,
            expected_amount: orderAmount || null,
            expected_bank_account: bankAccount || null,
            expected_bank_code: bankCode || null,
            // Individual validation statuses — เลขบัญชี/สาขาต้องตรงทุกใบ; ยอดใช้ผลรวมเมื่อหลายสลิป
            account_name_match: r.accountNameMatch !== undefined ? r.accountNameMatch : null,
            bank_code_match: r.bankCodeMatch !== undefined ? r.bankCodeMatch : null,
            amount_match: amountMatchValue !== null ? amountMatchValue : (r.amountMatch !== undefined ? r.amountMatch : null),
          }
        })
        .filter((s) => s !== null) // Remove null entries

      // Log what we're about to insert into ac_verified_slips
      console.log('[Verify Slips] All slips to insert (before validation):', slipsToInsert.map((s, idx) => s ? {
        index: idx + 1,
        verified_amount: s.verified_amount,
        hasEasyslipResponse: !!s.easyslip_response,
        validation_status: s.validation_status,
        validation_errors: s.validation_errors,
        is_validated: s.is_validated,
      } : null))

      // Insert or Update ALL slips (regardless of validation result)
      // Match existing by slip_storage_path (so "upload only" rows get updated with verification result)
      if (slipsToInsert.length > 0) {
        const storagePaths = slipsToInsert.map((s: any) => s.slip_storage_path).filter(Boolean)
        const existingByPath: Record<string, { id: string; slip_image_url: string }> = {}
        if (storagePaths.length > 0) {
          const { data: existingByStorage, error: checkErr } = await supabase
            .from('ac_verified_slips')
            .select('id, slip_image_url, slip_storage_path')
            .eq('order_id', orderId)
            .in('slip_storage_path', storagePaths)
          if (!checkErr && existingByStorage) {
            existingByStorage.forEach((r: any) => {
              if (r.slip_storage_path) existingByPath[r.slip_storage_path] = { id: r.id, slip_image_url: r.slip_image_url }
            })
          }
        }
        const toInsert = slipsToInsert.filter((s: any) => !s.slip_storage_path || !existingByPath[s.slip_storage_path])
        const toUpdate = slipsToInsert.filter((s: any) => s.slip_storage_path && existingByPath[s.slip_storage_path])

          // Insert new records (handle duplicate key errors gracefully)
          if (toInsert.length > 0) {
            try {
              const { data: insertedData, error: insertError } = await supabase
                .from('ac_verified_slips')
                .insert(toInsert)
                .select()

              if (insertError) {
                console.error('[Verify Slips] Error inserting verified slips:', insertError)
                
                // If it's a duplicate key error (slip_image_url exists in another order),
                // update the existing record to point to this order instead
                if (insertError.message.includes('duplicate key') || insertError.code === '23505' || insertError.message.includes('ac_verified_slips_slip_image_url_key')) {
                  console.log('[Verify Slips] Duplicate key detected for slip_image_url, updating existing records instead')
                  
                  // Update existing records by slip_image_url (regardless of order_id)
                  for (const slip of toInsert) {
                    if (!slip) continue
                    const { error: updateError } = await supabase
                      .from('ac_verified_slips')
                      .update({
                        order_id: slip.order_id,
                        slip_storage_path: slip.slip_storage_path ?? null,
                        verified_amount: slip.verified_amount,
                        verified_by: slip.verified_by,
                        easyslip_response: slip.easyslip_response,
                        easyslip_trans_ref: slip.easyslip_trans_ref,
                        easyslip_date: slip.easyslip_date,
                        easyslip_receiver_bank_id: slip.easyslip_receiver_bank_id,
                        easyslip_receiver_account: slip.easyslip_receiver_account,
                        is_validated: slip.is_validated,
                        validation_status: slip.validation_status,
                        validation_errors: slip.validation_errors,
                        expected_amount: slip.expected_amount,
                        expected_bank_account: slip.expected_bank_account,
                        expected_bank_code: slip.expected_bank_code,
                        account_name_match: slip.account_name_match,
                        bank_code_match: slip.bank_code_match,
                        amount_match: slip.amount_match,
                      })
                      .eq('slip_image_url', slip.slip_image_url)

                    if (updateError) {
                      console.error('[Verify Slips] Error updating verified slip:', updateError, 'for slip:', slip.slip_image_url)
                      // Continue with other slips even if one fails
                    } else {
                      console.log('[Verify Slips] Successfully updated existing verified slip:', slip.slip_image_url)
                    }
                  }
                } else {
                  throw new Error('เกิดข้อผิดพลาดในการบันทึกสลิปที่ตรวจสอบแล้ว: ' + insertError.message)
                }
              } else {
                console.log('[Verify Slips] Successfully inserted verified slips:', insertedData?.length || 0, 'records')
              }
            } catch (error: any) {
              // If insert fails with duplicate key, try to update instead
              if (error.message && (error.message.includes('duplicate key') || error.message.includes('ac_verified_slips_slip_image_url_key'))) {
                console.log('[Verify Slips] Catch: Duplicate key detected, updating existing records')
                for (const slip of toInsert) {
                  if (!slip) continue
                  const { error: updateError } = await supabase
                    .from('ac_verified_slips')
                    .update({
                      order_id: slip.order_id,
                      slip_storage_path: slip.slip_storage_path ?? null,
                      verified_amount: slip.verified_amount,
                      verified_by: slip.verified_by,
                      easyslip_response: slip.easyslip_response,
                      easyslip_trans_ref: slip.easyslip_trans_ref,
                      easyslip_date: slip.easyslip_date,
                      easyslip_receiver_bank_id: slip.easyslip_receiver_bank_id,
                      easyslip_receiver_account: slip.easyslip_receiver_account,
                      is_validated: slip.is_validated,
                      validation_status: slip.validation_status,
                      validation_errors: slip.validation_errors,
                      expected_amount: slip.expected_amount,
                      expected_bank_account: slip.expected_bank_account,
                      expected_bank_code: slip.expected_bank_code,
                      account_name_match: slip.account_name_match,
                      bank_code_match: slip.bank_code_match,
                      amount_match: slip.amount_match,
                    })
                    .eq('slip_image_url', slip.slip_image_url)

                  if (updateError) {
                    console.error('[Verify Slips] Error updating verified slip in catch:', updateError)
                  }
                }
              } else {
                throw error
              }
            }
          }

          // Update existing records (e.g. "upload only" rows matched by slip_storage_path)
          if (toUpdate.length > 0) {
            console.log('[Verify Slips] Updating', toUpdate.length, 'existing verified slips for this order')
            const updatePayload = (slip: any) => ({
              slip_image_url: slip.slip_image_url,
              slip_storage_path: slip.slip_storage_path ?? null,
              verified_amount: slip.verified_amount,
              verified_by: slip.verified_by,
              easyslip_response: slip.easyslip_response,
              easyslip_trans_ref: slip.easyslip_trans_ref,
              easyslip_date: slip.easyslip_date,
              easyslip_receiver_bank_id: slip.easyslip_receiver_bank_id,
              easyslip_receiver_account: slip.easyslip_receiver_account,
              is_validated: slip.is_validated,
              validation_status: slip.validation_status,
              validation_errors: slip.validation_errors,
              expected_amount: slip.expected_amount,
              expected_bank_account: slip.expected_bank_account,
              expected_bank_code: slip.expected_bank_code,
              account_name_match: slip.account_name_match,
              bank_code_match: slip.bank_code_match,
              amount_match: slip.amount_match,
            })
            for (const slip of toUpdate) {
              if (!slip?.slip_storage_path) continue
              const existing = existingByPath[slip.slip_storage_path]
              if (!existing) continue
              const { error: updateError } = await supabase
                .from('ac_verified_slips')
                .update(updatePayload(slip))
                .eq('id', existing.id)

              if (updateError) {
                console.error('[Verify Slips] Error updating verified slip:', updateError, 'for path:', slip.slip_storage_path)
              }
            }
            console.log('[Verify Slips] Successfully updated verified slips:', toUpdate.length, 'records')
          }
      } else {
        console.log('[Verify Slips] No slips to insert (no EasySlip response received)')
      }

      // แหล่งความจริงของยอดรวมสลิป: sum จาก ac_verified_slips (ไม่รวมสลิปที่ลบแล้ว)
      const { data: verifiedSlipsForOrder } = await supabase
        .from('ac_verified_slips')
        .select('verified_amount')
        .eq('order_id', orderId)
        .eq('is_deleted', false)
      const sumFromVerifiedSlips = (verifiedSlipsForOrder || []).reduce(
        (sum, r) => sum + (Number((r as any).verified_amount) || 0),
        0
      )
      totalFromSlips = sumFromVerifiedSlips

      // Now process validation results to determine order status
      // If all slips failed validation, mark as "ตรวจสอบไม่ผ่าน"
      if (successfulVerifications.length === 0) {
        const { error: updateError } = await supabase.rpc('or_apply_payment_review_status', { p_order_id: orderId, p_status: 'ตรวจสอบไม่ผ่าน', p_source: 'easyslip' })

        if (updateError) {
          console.error('Error updating order status:', updateError)
          throw new Error('เกิดข้อผิดพลาดในการอัพเดตสถานะออเดอร์: ' + updateError.message)
        }

        // ยอดจากสลิป (รวมทุกใบ ไม่รวมที่ลบ) — มาจาก ac_verified_slips (totalFromSlips ที่ query แล้ว)
        const displayTotal = totalFromSlips > 0 ? totalFromSlips : totalAmount
        let failedAmountStatus: AmountStatus = 'mismatch'
        if (displayTotal === orderAmount) failedAmountStatus = 'match'
        else if (displayTotal > orderAmount) failedAmountStatus = 'over'
        else if (displayTotal < orderAmount && displayTotal > 0) failedAmountStatus = 'under'

        // เลขบัญชีตรง สาขาตรง แต่ยอดเกิน และไม่มีสลิปซ้ำ → แสดงปุ่ม "ยืนยัน โอนเงินเกิน" แทน modal ไม่สำเร็จ
        if (displayTotal > orderAmount && allAccountNameMatch && allBankCodeMatch && !duplicateChecks.some((d) => d.isDuplicate)) {
          const overpay = displayTotal - orderAmount
          const msg = errors.length === 0 && validationErrors.length === 0
            ? `เลขบัญชีและสาขาตรงกัน แต่ยอดสลิปเกิน\n\nกรุณาเลือกว่าลูกค้ารับเงินส่วนเกินคืนหรือไม่`
            : `เลขบัญชีและสาขาตรงกัน แต่ยอดเกิน\n\n${validationErrors.length > 0 ? validationErrors.join('\n') + '\n\n' : ''}กรุณาเลือกว่าลูกค้ารับเงินส่วนเกินคืนหรือไม่`
          setVerificationModal({
            type: 'over_transfer',
            accountMatch: true,
            bankCodeMatch: true,
            amountStatus: 'over',
            orderAmount,
            totalAmount: displayTotal,
            overpayAmount: overpay,
            errors,
            validationErrors,
            statusMessage: msg,
            orderId,
          })
          return
        }

        const errorMessage = `ตรวจสอบสลิปไม่สำเร็จทั้งหมด\n\nบิลถูกย้ายไปเมนู "ตรวจสอบไม่ผ่าน"`
        setVerificationModal({
          type: 'failed',
          accountMatch: allAccountNameMatch,
          bankCodeMatch: allBankCodeMatch,
          amountStatus: failedAmountStatus,
          orderAmount,
          totalAmount: displayTotal,
          errors,
          validationErrors: [],
          statusMessage: errorMessage,
        })
        return
      }

      // กรณีหลายสลิป: ใช้ผลรวมจากทุกใบ (totalFromSlips) สำหรับเช็คยอด
      const amountForCheck = isMultiSlip ? totalFromSlips : totalAmount
      let newStatus: OrderStatus = 'ตรวจสอบไม่ผ่าน'
      let statusMessage = ''
      let amountStatus: AmountStatus = 'mismatch'
      const overpayAmount = amountForCheck > orderAmount ? amountForCheck - orderAmount : 0

      if (Math.abs(amountForCheck - orderAmount) <= 0.01) {
        amountStatus = 'match'
        if (validationErrors.length === 0 && errors.length === 0) {
          newStatus = 'ตรวจสอบแล้ว'
          statusMessage = `ตรวจสอบสลิปสำเร็จ! ยอดรวม: ฿${amountForCheck.toLocaleString()} (ยอดออเดอร์: ฿${orderAmount.toLocaleString()})`
        } else {
          newStatus = 'ตรวจสอบไม่ผ่าน'
          statusMessage = `ยอดเงินถูกต้อง แต่พบข้อผิดพลาดในการตรวจสอบ\n\nยอดรวม: ฿${amountForCheck.toLocaleString()} (ยอดออเดอร์: ฿${orderAmount.toLocaleString()})`
        }
      } else if (amountForCheck > orderAmount) {
        amountStatus = 'over'
        if (allAccountNameMatch && allBankCodeMatch && !duplicateChecks.some((d) => d.isDuplicate)) {
          // เลขบัญชีและสาขาตรง แต่ยอดเกิน และไม่มีสลิปซ้ำ → แสดง popup ยืนยันโอนเงินเกิน (ยังไม่อัปเดต DB)
          const msg = errors.length === 0 && validationErrors.length === 0
            ? `เลขบัญชีและสาขาตรงกัน\n\nกรุณาเลือกว่าลูกค้ารับเงินส่วนเกินคืนหรือไม่`
            : `เลขบัญชีและสาขาตรงกัน แต่ยอดเกิน\n\n${validationErrors.length > 0 ? validationErrors.join('\n') + '\n\n' : ''}กรุณาเลือกว่าลูกค้ารับเงินส่วนเกินคืนหรือไม่`
          setVerificationModal({
            type: 'over_transfer',
            accountMatch: true,
            bankCodeMatch: true,
            amountStatus: 'over',
            orderAmount,
            totalAmount: amountForCheck,
            overpayAmount,
            errors,
            validationErrors,
            statusMessage: msg,
            orderId,
          })
          return
        } else {
          newStatus = 'ตรวจสอบไม่ผ่าน'
          statusMessage = `ยอดสลิปเกิน แต่เลขบัญชีหรือสาขาไม่ตรง หรือมีข้อผิดพลาดในการตรวจสอบ\n\nยอดรวม: ฿${amountForCheck.toLocaleString()} (ยอดออเดอร์: ฿${orderAmount.toLocaleString()})`
        }
      } else {
        amountStatus = 'under'
        newStatus = 'ตรวจสอบไม่ผ่าน'
        statusMessage = `ยอดสลิปไม่พอ! ยอดรวม: ฿${amountForCheck.toLocaleString()} (ยอดออเดอร์: ฿${orderAmount.toLocaleString()})`
      }

      if (errors.length > 0 && successfulVerifications.length < slipStoragePaths.length) {
        newStatus = 'ตรวจสอบไม่ผ่าน'
      }
      if (errors.length > 0) {
        statusMessage += `\n\nสลิปที่สำเร็จ: ${successfulVerifications.join(', ')}\nสลิปที่ล้มเหลว: ${errors.length} ใบ`
      }

      // หากมีสลิปซ้ำอย่างน้อย 1 ใบ ให้ตั้งสถานะบิลเป็น ตรวจสอบไม่ผ่าน
      if (duplicateChecks.some((d) => d.isDuplicate)) {
        newStatus = 'ตรวจสอบไม่ผ่าน'
      }

      let statusForDb: OrderStatus = newStatus
      if (newStatus === 'ตรวจสอบแล้ว') {
        const { data: meta } = await supabase
          .from('or_orders')
          .select('channel_code, requires_confirm_design, admin_user')
          .eq('id', orderId)
          .maybeSingle()
        if (meta) {
          const ownerRole = await fetchOrderOwnerSalesRole(supabase, meta.admin_user)
          statusForDb = computePostSlipVerificationStatus(
            ownerRole,
            meta.channel_code,
            meta.requires_confirm_design,
            { fallbackNonPumpNonSales: 'ตรวจสอบแล้ว' },
          )
        }
      }

      const { error: updateError } = await supabase.rpc('or_apply_payment_review_status', { p_order_id: orderId, p_status: statusForDb, p_source: 'easyslip' })

      if (updateError) {
        console.error('Error updating order status:', updateError)
        throw new Error('เกิดข้อผิดพลาดในการอัพเดตสถานะออเดอร์: ' + updateError.message)
      }

      const modalType: VerificationResultType =
        statusForDb === 'ตรวจสอบแล้ว' ||
        statusForDb === 'ไม่ต้องออกแบบ' ||
        statusForDb === 'รอตรวจคำสั่งซื้อ'
          ? 'success'
          : 'failed'
      setVerificationModal({
        type: modalType,
        accountMatch: allAccountNameMatch ? true : (errors.length === 0 ? false : null),
        bankCodeMatch: allBankCodeMatch ? true : (errors.length === 0 ? false : null),
        amountStatus,
        orderAmount,
        totalAmount: amountForCheck,
        overpayAmount: overpayAmount > 0 ? overpayAmount : undefined,
        errors,
        validationErrors,
        statusMessage,
      })
    } catch (error: any) {
      console.error('[Verify Slips] Error:', error)
      throw error
    }
  }

  const parseNumber = (value: unknown) => {
    if (value == null) return 0
    const n = parseFloat(String(value).replace(/,/g, ''))
    return Number.isFinite(n) ? n : 0
  }

  const parseTimeString = (value: unknown) => {
    if (!value) return null
    const s = String(value).trim()
    if (!s) return null
    return s.length >= 5 ? s.substring(0, 5) : s
  }

  const toDateString = (d: Date | null) => (d && !isNaN(d.getTime()) ? d.toISOString().split('T')[0] : null)

  const excelDateToJSDate = (serial: unknown) => {
    if (typeof serial !== 'number' || isNaN(serial)) return null
    const utcDays = Math.floor(serial - 25569)
    const utcValue = utcDays * 86400
    const dateInfo = new Date(utcValue * 1000)
    const fractionalDay = serial - Math.floor(serial) + 0.0000001
    let totalSeconds = Math.floor(86400 * fractionalDay)
    const seconds = totalSeconds % 60
    totalSeconds -= seconds
    const hours = Math.floor(totalSeconds / (60 * 60))
    const minutes = Math.floor(totalSeconds / 60) % 60
    return new Date(dateInfo.getFullYear(), dateInfo.getMonth(), dateInfo.getDate(), hours, minutes, seconds)
  }

  const findHeader = (headers: string[], possibleNames: string[]) => {
    const lowerCaseNames = possibleNames.map((name) => name.toLowerCase().trim())
    for (const header of headers) {
      if (header && lowerCaseNames.includes(header.toLowerCase().trim())) return header
    }
    return null
  }

  const downloadStandardOrderTemplate = () => {
    const headers = [
      'ช่องทาง',
      'ชื่อลูกค้า',
      'ที่อยู่ลูกค้า',
      'ราคา/หน่วย',
      'ค่าส่ง',
      'ส่วนลด',
      'วิธีการชำระ',
      'ชื่อโปรโมชั่น',
      'วันที่ชำระ',
      'เวลาที่ชำระ',
      'ชื่อสินค้า',
      'สีหมึก',
      'ชั้นที่',
      'ลายการ์ตูน',
      'ลายเส้น',
      'ฟอนต์',
      'บรรทัด 1',
      'บรรทัด 2',
      'บรรทัด 3',
      'จำนวน',
      'หมายเหตุ',
      'ไฟล์แนบ',
    ]
    const sampleData = [
      [
        'SP',
        'สมชาย ใจดี',
        '123/45 ถ.สุขุมวิท พระโขนง คลองเตย กทม. 10110',
        150,
        30,
        0,
        'โอน',
        'โปร 9.9',
        '2025-10-15',
        '10:30',
        'ป้ายชื่อรีดติด',
        'ดำ',
        '1',
        'กระต่าย',
        'เส้นปกติ',
        'TH01',
        'ด.ช. รักเรียน',
        'ชั้น ป.1',
        '',
        2,
        'ไม่มี',
        '',
      ],
    ]
    const worksheet = XLSX.utils.aoa_to_sheet([headers, ...sampleData])
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'OrderTemplate')
    XLSX.writeFile(workbook, 'TRKids_Multi_Order_Template_Simple.xlsx')
  }

  const downloadPgtrTemplate = () => {
    const headers = [
      '#',
      'วันที่สั่งซื้อ',
      'เวลา',
      'หลักฐานการโอน',
      'ราคาก่อนส่วนลด',
      'ค่าขนส่ง',
      'coupon',
      'ส่วนลด admin',
      'ยอดสุทธิ',
      'ตัวแทน',
      'แอดมิน',
      'ช่องทางการสั่งซื้อ',
      'เลขออร์เดอร์',
      'ชื่อสินค้า',
      'รหัสสินค้า',
      'ฟอนต์',
      'รหัสรูปแบบ',
      'Underline',
      'Ink',
      'สี',
      'Label1',
      'Label2',
      'Label3',
      'จำนวน',
      'comment',
      'remark',
      'ชื่อสกุลผู้รับ',
      'โทรศัพท์',
      'อีเมล',
      'จังหวัด',
      'เขตอำเภอ',
      'ตำบลปลายทาง',
      'รหัสไปษณีย์',
      'ที่อยู่ผู้รับ',
      'ที่อยู่เต็ม',
    ]
    const worksheet = XLSX.utils.aoa_to_sheet([headers])
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, worksheet, 'PGTR_Template')
    XLSX.writeFile(workbook, 'TRKids_PGTR_Order_Template.xlsx')
  }

  const checkImportedOrderCompleteness = (order: ImportedOrder) => {
    if (!order.customer_name || !order.customer_address) return false
    if (order.channel_code !== 'CLAIM' && order.channel_code !== 'INFU') {
      if (order.total_amount <= 0 || !order.payment_method) return false
    }
    if (!order.items || order.items.length === 0) return false
    for (const item of order.items) {
      if (!item.product_id) return false
    }
    return true
  }

  const applyStampInkLogicToOrderObject = (order: ImportedOrder) => {
    const originalItems = [...order.items]
    originalItems.forEach((item) => {
      const product = products.find((p) => p.id === item.product_id)
      if (!product || !product.product_category || !product.product_category.toUpperCase().includes('STAMP')) return
      const inkColor = item.ink_color || ''
      const targetColors = { เขียว: 'เขียว', ดำ: 'ดำ', แดง: 'แดง', น้ำเงิน: 'น้ำเงิน' }
      const matchedColor = Object.keys(targetColors).find(
        (c) => inkColor.includes(c) && inkColor.includes('พลาสติก')
      )
      if (!matchedColor) return
      const inkProductName = `หมึกแฟลชพลาสติก 5 ml. (${matchedColor})`
      const inkProductToAdd = products.find((p) => p.product_name === inkProductName)
      if (!inkProductToAdd) return
      if (!order.items.some((existing) => existing.product_id === inkProductToAdd.id)) {
        order.items.push({
          product_id: inkProductToAdd.id,
          product_name: inkProductToAdd.product_name,
          quantity: 1,
          ink_color: '',
          product_type: '',
          cartoon_pattern: '',
          line_pattern: '',
          font: '',
          line_1: '',
          line_2: '',
          line_3: '',
          notes: 'สินค้าแถม',
          file_attachment: '',
        })
      }
    })
  }

  const parseStandardRows = (rows: unknown[][]) => {
    const processed: ImportedOrder[] = []
    let current: ImportedOrder | null = null
    for (let i = 1; i < rows.length; i += 1) {
      const r = rows[i] || []
      if (r.every((c) => String(c ?? '').trim() === '')) continue
      if (String(r[0] ?? '').trim() && String(r[1] ?? '').trim()) {
        const shippingCost = parseNumber(r[4])
        const discount = parseNumber(r[5])
        current = {
          channel_code: String(r[0] || '').trim(),
          customer_name: String(r[1] || '').trim(),
          customer_address: String(r[2] || '').trim(),
          price: 0,
          shipping_cost: shippingCost,
          discount,
          total_amount: 0,
          payment_method: String(r[6] || '').trim() || null,
          promotion: String(r[7] || '').trim() || null,
          payment_date: r[8] ? String(r[8]).trim() : null,
          payment_time: parseTimeString(r[9]),
          items: [],
        }
        processed.push(current)
      }
      if (String(r[10] || '').trim() && current) {
        const lookup = String(r[10] || '').trim().toLowerCase()
        const p = products.find(
          (x) =>
            ((x.product_code || '').toLowerCase() === lookup ||
              (x.product_name || '').toLowerCase().includes(lookup)) &&
            !String(x.product_code || '').startsWith('22')
        )
        current.items.push({
          product_id: p ? p.id : null,
          product_name: p ? p.product_name : String(r[10] || ''),
          unit_price: parseNumber(r[3]),
          ink_color: String(r[11] || ''),
          product_type: String(r[12] || ''),
          cartoon_pattern: String(r[13] || ''),
          line_pattern: String(r[14] || ''),
          font: String(r[15] || ''),
          line_1: String(r[16] || ''),
          line_2: String(r[17] || ''),
          line_3: String(r[18] || ''),
          quantity: parseInt(String(r[19] || '1'), 10) || 1,
          notes: String(r[20] || ''),
          file_attachment: String(r[21] || ''),
        })
      }
    }
    for (const order of processed) {
      const itemsTotal = order.items.reduce(
        (sum, it) => sum + (it.quantity || 1) * (it.unit_price || 0),
        0
      )
      order.price = itemsTotal
      order.total_amount = itemsTotal + order.shipping_cost - order.discount
    }
    return processed
  }

  const parsePgtrJson = (json: Record<string, any>[]) => {
    const map = new Map<string, ImportedOrder>()
    const headers = Object.keys(json[0] || {})
    const orderH = findHeader(headers, ['เลขออร์เดอร์', 'เลขที่ออเดอร์', 'Order Number'])
    json.forEach((r) => {
      const rawB = String((orderH ? r[orderH] : r['เลขออร์เดอร์']) || '').trim()
      if (!rawB) return
      let billNo = rawB
      const lastDash = rawB.lastIndexOf('-')
      if (lastDash > 0 && !isNaN(Number(rawB.substring(lastDash + 1)))) {
        billNo = rawB.substring(0, lastDash)
      }
      if (!map.has(billNo)) {
        const pVal = parseNumber(r['ราคาก่อนส่วนลด'])
        const sVal = parseNumber(r['ค่าขนส่ง'])
        const dVal = parseNumber(r['ส่วนลด admin'])
        let pDate: string | null = null
        let pTime: string | null = null
        const rawDate = r['วันที่สั่งซื้อ']
        if (rawDate) {
          const dObj = typeof rawDate === 'number' ? excelDateToJSDate(rawDate) : new Date(rawDate)
          pDate = toDateString(dObj)
          if (dObj && dObj.getHours() + dObj.getMinutes() > 0) {
            pTime = `${String(dObj.getHours()).padStart(2, '0')}:${String(dObj.getMinutes()).padStart(2, '0')}`
          }
        }
        if (r['เวลา']) pTime = parseTimeString(r['เวลา'])
        map.set(billNo, {
          bill_no: billNo,
          channel_code: 'PGTR',
          channel_order_no: billNo,
          customer_name: String(r['ชื่อสกุลผู้รับ'] || ''),
          customer_address: String(r['ที่อยู่เต็ม'] || ''),
          price: pVal,
          shipping_cost: sVal,
          discount: dVal,
          total_amount: pVal + sVal - dVal,
          payment_method: 'โอน',
          payment_date: pDate,
          payment_time: pTime,
          items: [],
        })
      }
      const curr = map.get(billNo)
      if (!curr) return
      const pCode = String(r['รหัสสินค้า'] || '').split('-')[0]
      const p = products.find((x) => x.product_code === pCode && !String(x.product_code || '').startsWith('22'))
      curr.items.push({
        product_id: p ? p.id : null,
        product_name: p ? p.product_name : String(r['ชื่อสินค้า'] || 'รหัสไม่ตรง'),
        ink_color: String(r['Ink'] || r['สี'] || '').trim(),
        cartoon_pattern: p && (p.product_category || '').toUpperCase().includes('UV') ? String(r['ชื่อสินค้า'] || '') : '',
        line_pattern: String(r['Underline'] || ''),
        font: String(r['ฟอนต์'] || r['font'] || ''),
        line_1: String(r['Label1'] || ''),
        line_2: String(r['Label2'] || ''),
        line_3: String(r['Label3'] || ''),
        quantity: parseInt(String(r['จำนวน'] || '1'), 10) || 1,
        notes: String(r['comment'] || r['remark'] || ''),
      })
    })
    return Array.from(map.values())
  }

  const parseWyJson = (json: Record<string, any>[]) => {
    const map = new Map<string, ImportedOrder>()
    json.forEach((r) => {
      const billNo = String(r['เลขบิล'] || '').trim()
      if (!billNo) return
      const hasValue = (value: unknown) => value != null && String(value).trim() !== ''
      const rowDiscount = parseNumber(r['ส่วนลด'])
      const rowShipping = parseNumber(r['ค่าส่ง'])
      const rowTotal = parseNumber(r['ยอดสุทธิ'])
      const rowPriceBeforeDiscount = parseNumber(r['ราคาก่อนลด'])
      const rowPriceAfterDiscount = parseNumber(r['ราคาหลังลด'])
      if (!map.has(billNo)) {
        const wyCustomer = mapWyCustomerFields(r)
        let pDate: string | null = null
        let pTime: string | null = null
        const rawDate = r['วันที่สั่งซื้อ']
        if (rawDate) {
          const dObj = typeof rawDate === 'number' ? excelDateToJSDate(rawDate) : new Date(rawDate)
          pDate = toDateString(dObj)
          if (dObj && dObj.getHours() + dObj.getMinutes() > 0) {
            pTime = `${String(dObj.getHours()).padStart(2, '0')}:${String(dObj.getMinutes()).padStart(2, '0')}`
          }
        }
        if (r['เวลา']) pTime = parseTimeString(r['เวลา'])
        map.set(billNo, {
          bill_no: billNo,
          channel_code: 'WY',
          channel_order_no: billNo,
          customer_name: wyCustomer.customerName,
          recipient_name: wyCustomer.recipientName || null,
          customer_address: String(r['ชื่อที่อยู่-เบอร์โทรผู้รับ'] || r['ที่อยู่'] || r['เลขพัสดุ'] || ''),
          // `ราคา` is an item unit price, not the order subtotal.
          price: hasValue(r['ราคาก่อนลด'])
            ? rowPriceBeforeDiscount
            : hasValue(r['ราคาหลังลด'])
              ? rowPriceAfterDiscount + rowDiscount
              : Math.max(0, rowTotal - rowShipping + rowDiscount),
          shipping_cost: rowShipping,
          discount: rowDiscount,
          total_amount: rowTotal,
          payment_method: 'โอน',
          payment_date: pDate,
          payment_time: pTime,
          items: [],
        })
      }
      const curr = map.get(billNo)
      if (!curr) return
      // WY normally puts bill totals on only one item row. Accept that row
      // wherever it occurs and do not let later blank cells erase the totals.
      if (hasValue(r['ส่วนลด'])) curr.discount = rowDiscount
      if (hasValue(r['ค่าส่ง'])) curr.shipping_cost = rowShipping
      if (hasValue(r['ยอดสุทธิ'])) curr.total_amount = rowTotal
      if (hasValue(r['ราคาก่อนลด'])) curr.price = rowPriceBeforeDiscount
      else if (hasValue(r['ราคาหลังลด'])) curr.price = rowPriceAfterDiscount + curr.discount
      const rawCode = String(r['รหัส'] || '').trim().replace(/^'+/, '')
      const rowProductName = String(r['สินค้า'] || '').trim()
      const p = findWyProduct(products, rawCode, rowProductName)
      curr.items.push({
        product_id: p ? p.id : null,
        product_name: p ? p.product_name : String(r['สินค้า'] || 'รหัสไม่ตรง'),
        source_product_code: rawCode,
        unit_price: parseNumber(r['ราคา']) || parseNumber(r['ราคาหลังลด']) || parseNumber(r['ราคาก่อนลด']),
        cartoon_pattern: '',
        line_pattern: '',
        line_1: String(r['บรรทัด1'] || ''),
        line_2: String(r['บรรทัด2'] || ''),
        line_3: '',
        font: String(r['font'] || ''),
        quantity: parseInt(String(r['จำนวน'] || '1'), 10) || 1,
        notes: String(r['หมายเหตุ'] || ''),
      })
    })
    return Array.from(map.values()).map((order) => {
      // Fallback for older exports without a subtotal column.
      if (order.price <= 0 && order.total_amount > 0) {
        order.price = Math.max(0, order.total_amount - order.shipping_cost + order.discount)
      }
      return order
    })
  }

  async function processAndSaveImportedOrders(ordersToImport: ImportedOrder[], useProvidedBillNo = false) {
    if (!user) {
      setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเข้าสู่ระบบก่อนนำเข้าออเดอร์' })
      setImportBusy(false)
      return
    }
    if (ordersToImport.length === 0) {
      setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'ไม่พบข้อมูลออเดอร์ในไฟล์' })
      setImportBusy(false)
      return
    }
    setImportBusy(true)
    setImportSummary(null)
    setImportDuplicateModal({ open: false, entries: [] })
    try {
      const adminUser = user.username || user.email || ''
      const todayStr = new Date().toISOString().slice(0, 10)
      let successCount = 0
      let waitingCount = 0
      let skippedCount = 0
      let errorCount = 0
      const errorLines: string[] = []
      let existingBillNos = new Set<string>()
      if (useProvidedBillNo) {
        const billNos = ordersToImport.map((o) => o.bill_no).filter(Boolean) as string[]
        if (billNos.length > 0) {
          const { data } = await supabase.from('or_orders').select('bill_no').in('bill_no', billNos)
          existingBillNos = new Set((data || []).map((d: { bill_no: string }) => d.bill_no))
        }
      }

      const importDupEntries: { customerName: string; channelCode: string; billNo: string }[] = []

      for (const order of ordersToImport) {
        try {
          if (useProvidedBillNo) {
            const billNoPre = order.bill_no || ''
            if (!billNoPre) {
              errorCount += 1
              errorLines.push('ไม่พบเลขบิลสำหรับออเดอร์ในไฟล์')
              continue
            }
            if (existingBillNos.has(billNoPre)) {
              skippedCount += 1
              importDupEntries.push({
                customerName: order.customer_name || '',
                channelCode: String(order.channel_code || '').trim(),
                billNo: billNoPre,
              })
              continue
            }
          }

          applyStampInkLogicToOrderObject(order)
          const unmatchedItems = order.items.filter((item) => !item.product_id)
          if (order.items.length === 0 || unmatchedItems.length > 0) {
            errorCount += 1
            const label = useProvidedBillNo ? (order.bill_no || '') : String(order.channel_code || '')
            const unmatchedLabels = unmatchedItems
              .map((item) => item.source_product_code || item.product_name)
              .filter(Boolean)
              .join(', ')
            errorLines.push(
              `${label || 'นำเข้า'}: ${
                order.items.length === 0
                  ? 'ไม่มีรายการสินค้า'
                  : `ไม่พบสินค้าในระบบ (${unmatchedLabels || 'ไม่ทราบรหัส'}) จึงไม่นำเข้าทั้งบิล`
              }`,
            )
            continue
          }
          const matchedItems = order.items

          let billNo = ''
          if (!useProvidedBillNo) {
            billNo = await generateBillNo(order.channel_code)
            if (!billNo) {
              errorCount += 1
              errorLines.push('ไม่พบเลขบิลสำหรับออเดอร์ในไฟล์')
              continue
            }
          } else {
            billNo = order.bill_no || ''
          }

        const isComplete = checkImportedOrderCompleteness(order)
        const channelCode = String(order.channel_code || '').trim()
        // กันบิลค้างสถานะ "ลงข้อมูลเสร็จสิ้น" จากการ import ซึ่งไม่มีแท็บแสดงในหน้า Orders
        // Import ที่ข้อมูลครบจะไป "ตรวจสอบแล้ว" เฉพาะช่องทางที่อนุญาต auto-verified เท่านั้น
        const importedStatus: 'รอลงข้อมูล' | 'ตรวจสอบแล้ว' =
          channelCode === 'WY' || (isComplete && CHANNELS_COMPLETE_TO_VERIFIED.includes(channelCode))
            ? 'ตรวจสอบแล้ว'
            : 'รอลงข้อมูล'
          let importedBillingDetails: Record<string, string | null> | null = null
          try {
            const parsedAddress = await parseAddressText(order.customer_address || '', supabase)
            importedBillingDetails = {
              address_line: parsedAddress.addressLine || null,
              sub_district: parsedAddress.subDistrict || null,
              district: parsedAddress.district || null,
              province: parsedAddress.province || null,
              postal_code: parsedAddress.postalCode || null,
              mobile_phone: parsedAddress.mobilePhone || null,
            }
          } catch {
            importedBillingDetails = null
          }
          const orderData = {
            channel_code: order.channel_code,
            ...(useProvidedBillNo && channelCode === 'WY' ? { wy_imported: true } : {}),
            customer_name: order.customer_name || '',
            recipient_name: order.recipient_name || null,
            customer_address: order.customer_address || '',
            channel_order_no: order.channel_order_no ?? null,
            price: order.price || 0,
            shipping_cost: order.shipping_cost || 0,
            discount: order.discount || 0,
            total_amount: order.total_amount || 0,
            payment_method: order.payment_method || null,
            promotion: order.promotion || null,
            payment_date: order.payment_date || null,
            payment_time: order.payment_time || null,
            status: importedStatus,
            // นำเข้าจากไฟล์ (WY / Standard / PGTR): ไม่ตั้งค่าป้ายออกแบบ — ติ๊กได้ภายหลังในฟอร์ม
            requires_confirm_design: false,
            admin_user: adminUser,
            entry_date: todayStr,
            billing_details: importedBillingDetails,
          }
          const { data: inserted, error: insertErr } = await supabase
            .from('or_orders')
            .insert({ ...orderData, bill_no: billNo })
            .select()
            .single()
          if (insertErr || !inserted?.id) {
            errorCount += 1
            errorLines.push(`${billNo}: ${insertErr?.message || 'ไม่สามารถบันทึกออเดอร์ได้'}`)
            continue
          }
          const orderId = inserted.id
          const itemsToInsert = matchedItems.map((item, index) => ({
              order_id: orderId,
              item_uid: `${billNo}-${index + 1}`,
              product_id: item.product_id!,
              product_name: item.product_name || '',
              quantity: item.quantity || 1,
              unit_price: item.unit_price || 0,
              ink_color: item.ink_color || null,
              product_type: item.product_type || 'ชั้น1',
              cartoon_pattern: item.cartoon_pattern || null,
              line_pattern: item.line_pattern || null,
              font: item.font || null,
              line_1: item.line_1 || null,
              line_2: item.line_2 || null,
              line_3: item.line_3 || null,
              no_name_line: !!(item as { no_name_line?: boolean }).no_name_line,
              is_free: !!(item as { is_free?: boolean }).is_free,
              notes: item.notes || null,
              file_attachment: item.file_attachment || null,
              attachment_name: item.attachment_name?.trim() || null,
            }))
          const { error: itemsErr } = await supabase.from('or_order_items').insert(itemsToInsert)
          if (itemsErr) {
            await supabase.from('or_orders').delete().eq('id', orderId)
            errorCount += 1
            errorLines.push(`${billNo}: ${itemsErr.message}`)
            continue
          }
        if (importedStatus === 'รอลงข้อมูล') waitingCount += 1
          successCount += 1
        } catch (err: any) {
          errorCount += 1
          errorLines.push(err?.message || 'เกิดข้อผิดพลาดในการนำเข้า')
        }
      }
      const summaryLines = [
        'นำเข้าเสร็จสิ้น',
        `สำเร็จ: ${successCount}`,
        `รอลงข้อมูล: ${waitingCount}`,
        `ข้าม (เลขบิลจากไฟล์มีในระบบแล้ว): ${skippedCount}`,
        `ผิดพลาด: ${errorCount}`,
      ]
      if (errorLines.length > 0) {
        summaryLines.push('', 'ตัวอย่างข้อผิดพลาด:', ...errorLines.slice(0, 5))
      }
      setImportSummary(summaryLines.join('\n'))
      if (importDupEntries.length > 0) {
        setImportDuplicateModal({ open: true, entries: importDupEntries })
        setImportModalOpen(false)
      }
      // แจ้ง Sidebar ให้อัปเดตตัวเลขเมนูทันที
      if (successCount > 0 || waitingCount > 0) {
        window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
      }
    } finally {
      setImportBusy(false)
    }
  }

  async function handleSmartImport(file: File) {
    if (!file) return
    if (products.length === 0) {
      setMessageModal({ open: true, title: 'นำเข้าไม่สำเร็จ', message: 'ยังโหลดรายการสินค้าไม่เสร็จ กรุณาลองอีกครั้ง' })
      return
    }
    setImportBusy(true)
    setImportSummary(null)
    const reader = new FileReader()
    reader.onload = async (e) => {
      try {
        const buf = e.target?.result
        if (!buf) throw new Error('ไม่สามารถอ่านไฟล์ได้')
        const workbook = XLSX.read(new Uint8Array(buf as ArrayBuffer), { type: 'array', cellDates: true })
        const sheet = workbook.Sheets[workbook.SheetNames[0]]
        const json = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, { raw: false, defval: '' })
        if (json.length === 0) throw new Error('ไฟล์ไม่มีข้อมูล')
        // Versioned web exports must be detected before PGTR's order-number heuristic.
        if (Object.prototype.hasOwnProperty.call(json[0], 'schema_version')) {
          const orders = parseWebOrderRows(json)
          const summary: string[] = []
          for (const order of orders) {
            const { data, error } = await supabase.rpc('import_web_order', { payload: order })
            if (error) summary.push(`${order.channel_order_no}: ไม่สำเร็จ — ${error.message}`)
            else summary.push(`${order.channel_order_no}: ${data.status === 'exists' ? 'มีแล้ว' : 'นำเข้าแล้ว'} (${data.bill_no})`)
          }
          setImportSummary(summary.join('\n'))
          window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
          setImportBusy(false)
          return
        }
        const headers = Object.keys(json[0])
        const orderH = findHeader(headers, ['เลขออร์เดอร์', 'เลขที่ออเดอร์', 'Order Number'])
        if (orderH) {
          const parsed = parsePgtrJson(json)
          await processAndSaveImportedOrders(parsed, true)
        } else if (headers.includes('เลขบิล') && String(json[0]['เลขบิล']).toUpperCase().startsWith('WY')) {
          throw new Error('ไฟล์นี้เป็นรูปแบบ WY กรุณาใช้ปุ่ม "Import Order (WY)"')
        } else {
          const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) as unknown[][]
          const parsed = parseStandardRows(rows)
          await processAndSaveImportedOrders(parsed, false)
        }
      } catch (err: any) {
        setMessageModal({ open: true, title: 'นำเข้าไม่สำเร็จ', message: err?.message || String(err) })
        setImportBusy(false)
      }
    }
    reader.onerror = () => {
      setMessageModal({ open: true, title: 'นำเข้าไม่สำเร็จ', message: 'ไม่สามารถอ่านไฟล์ได้' })
      setImportBusy(false)
    }
    reader.readAsArrayBuffer(file)
  }

  const repairWyCsvContent = (content: string) => {
    const allLines = content.split(/\r?\n/).filter((line) => line.trim() !== '')
    if (allLines.length === 0) return ''
    const processedLines: string[] = []
    const headerLine = allLines[0]
    processedLines.push(headerLine)
    for (let i = 1; i < allLines.length; i += 1) {
      const currentLine = allLines[i]
      if (currentLine.startsWith('WY')) {
        processedLines.push(currentLine)
      } else if (processedLines.length > 1) {
        processedLines[processedLines.length - 1] += `, ${currentLine}`
      }
    }
    return processedLines.join('\n')
  }

  type PapaParseResult<T> = { data?: T[] }
  type PapaParseConfig<T> = {
    delimiter?: string
    header?: boolean
    skipEmptyLines?: boolean
    transformHeader?: (h: string) => string
    complete?: (results: PapaParseResult<T>) => void | Promise<void>
  }
  const papaParse = (Papa as unknown as { parse: (input: string, config: PapaParseConfig<Record<string, string>>) => void }).parse

  async function handleWyConvert(file: File) {
    if (!file) return
    if (products.length === 0) {
      setMessageModal({ open: true, title: 'นำเข้าไม่สำเร็จ', message: 'ยังโหลดรายการสินค้าไม่เสร็จ กรุณาลองอีกครั้ง' })
      return
    }
    setImportBusy(true)
    setWyStatus('กำลังประมวลผลไฟล์...')
    const reader = new FileReader()
    reader.onload = (e) => {
      try {
        const content = String(e.target?.result || '')
        const repaired = repairWyCsvContent(content)
        papaParse(repaired, {
          delimiter: '\t',
          header: true,
          skipEmptyLines: true,
          transformHeader: (h: string) => h.trim(),
          complete: async (results: PapaParseResult<Record<string, string>>) => {
            const finalData = (results.data || [])
              .filter((row: Record<string, string>) => row['เลขบิล'] && row['เลขบิล'] !== 'เลขบิล')
              .map((row: Record<string, string>) => {
                const newRow: Record<string, string> = {}
                Object.keys(row || {}).forEach((key) => {
                  let value = row[key]?.toString() ?? ''
                  value = value.trim()
                  if (value.startsWith("'")) value = value.substring(1)
                  newRow[key.trim()] = value
                })
                return newRow
              })
            if (finalData.length > 0) {
              setWyStatus(`แปลงสำเร็จ! กำลังนำเข้า ${finalData.length} แถว...`)
              const parsed = parseWyJson(finalData)
              await processAndSaveImportedOrders(parsed, true)
              setWyStatus(`ประมวลผลไฟล์แล้ว ${finalData.length} แถว (${parsed.length} บิล) ดูผลการบันทึกด้านล่าง`)
            } else {
              setWyStatus('ไม่พบข้อมูลที่สามารถแสดงผลได้ในไฟล์')
            }
            setImportBusy(false)
          },
        })
      } catch (err: any) {
        setWyStatus(err?.message || 'เกิดข้อผิดพลาดในการอ่านไฟล์')
        setImportBusy(false)
      }
    }
    reader.onerror = () => {
      setWyStatus('ไม่สามารถอ่านไฟล์ได้')
      setImportBusy(false)
    }
    reader.readAsText(file, 'UTF-8')
  }

  /** ตรวจรายการเคลมในมอดัลก่อนส่งอนุมัติ */
  function claimDraftIsValid(rows: ClaimDraftRow[]): boolean {
    if (!rows.length) return false
    return rows.every((r) => {
      if (!r.product_id) return false
      const q = Number(r.quantity)
      if (!Number.isFinite(q) || q < 1) return false
      if (r.is_free) return true
      const up = Number(r.unit_price)
      if (!Number.isFinite(up) || up < 0) return false
      return true
    })
  }

  async function loadClaimDraftAndGoStep3() {
    if (!selectedClaimRefOrder?.id) return
    setClaimDraftLoading(true)
    try {
      const { data, error } = await supabase
        .from('or_order_items')
        .select('*')
        .eq('order_id', selectedClaimRefOrder.id)
        .order('created_at', { ascending: true })
      if (error) throw error
      const list = data || []
      const rows: ClaimDraftRow[] = list.map((item: Record<string, unknown>, idx: number) => ({
        key: `cd-${String(item.id || idx)}-${idx}`,
        product_id: item.product_id ? String(item.product_id) : null,
        product_name: String(item.product_name ?? ''),
        quantity: Number(item.quantity) || 1,
        unit_price: Number(item.unit_price) || 0,
        ink_color: item.ink_color != null ? String(item.ink_color) : null,
        product_type: item.product_type != null ? String(item.product_type) : 'ชั้น1',
        cartoon_pattern: item.cartoon_pattern != null ? String(item.cartoon_pattern) : null,
        line_pattern: item.line_pattern != null ? String(item.line_pattern) : null,
        font: item.font != null ? String(item.font) : null,
        line_1: item.line_1 != null ? String(item.line_1) : null,
        line_2: item.line_2 != null ? String(item.line_2) : null,
        line_3: item.line_3 != null ? String(item.line_3) : null,
        no_name_line: !!(item as { no_name_line?: boolean }).no_name_line,
        is_free: !!(item as { is_free?: boolean }).is_free,
        notes: item.notes != null ? String(item.notes) : null,
        file_attachment: item.file_attachment != null ? String(item.file_attachment) : null,
        attachment_name: item.attachment_name != null ? String(item.attachment_name) : null,
      }))
      setClaimDraftItems(rows)
      setClaimShippingCost(Number(selectedClaimRefOrder.shipping_cost) || 0)
      setClaimStep(3)
    } catch (e: any) {
      console.error('Error loading claim items:', e)
      setMessageModal({ open: true, title: 'เกิดข้อผิดพลาด', message: e?.message || 'โหลดรายการบิลไม่สำเร็จ' })
    } finally {
      setClaimDraftLoading(false)
    }
  }

  function normalizeClaimSupportingUrl(raw: string): string | null {
    const s = raw.trim()
    if (!s) return null
    if (/^https?:\/\//i.test(s)) return s
    return `https://${s}`
  }

  /** ส่งคำขอเคลมให้บัญชีอนุมัติ (สร้างบิล REQ หลังอนุมัติเท่านั้น) */
  async function handleClaimSubmitForApproval() {
    if (!selectedClaimRefOrder?.bill_no || !selectedClaimRefOrder?.id || !selectedClaimType?.trim()) return
    if (!claimDescription.trim()) {
      setMessageModal({
        open: true,
        title: 'ข้อมูลไม่ครบ',
        message: 'กรุณากรอกคำอธิบายการเคลม',
      })
      return
    }
    if (!claimDraftIsValid(claimDraftItems)) {
      setMessageModal({
        open: true,
        title: 'ข้อมูลไม่ครบ',
        message: 'กรุณาเลือกสินค้าให้ครบ จำนวนอย่างน้อย 1 และราคาต่อหน่วย (หรือติ๊กของแถม)',
      })
      return
    }
    setClaimConfirmSubmitting(true)
    try {
      const ref = selectedClaimRefOrder
      const adminUser = user?.username ?? user?.email ?? ''
      const itemsTotal = claimDraftItems.reduce(
        (s, r) => s + (r.is_free ? 0 : (Number(r.quantity) || 0) * (Number(r.unit_price) || 0)),
        0,
      )
      const shipping = Number(claimShippingCost) || 0
      // บิลเคลมใหม่ไม่สืบทอดส่วนลดจากบิลเก่า — คิดยอดจากรายการ + ค่าส่งเท่านั้น
      const discount = 0
      const totalAmount = itemsTotal + shipping - discount
      const order = {
        channel_code: ref.channel_code,
        customer_name: ref.customer_name || '',
        customer_address: ref.customer_address || '',
        channel_order_no: ref.channel_order_no ?? null,
        recipient_name: ref.recipient_name ?? null,
        scheduled_pickup_at: ref.scheduled_pickup_at ?? null,
        price: itemsTotal,
        shipping_cost: shipping,
        discount,
        total_amount: totalAmount,
        payment_method: ref.payment_method ?? null,
        promotion: ref.promotion ?? null,
        payment_date: ref.payment_date ?? null,
        payment_time: ref.payment_time ?? null,
        status: 'รอลงข้อมูล' as const,
        admin_user: adminUser,
        entry_date: new Date().toISOString().slice(0, 10),
        claim_type: selectedClaimType.trim(),
        claim_details: claimDescription.trim() || null,
        billing_details: ref.billing_details ?? null,
        packing_meta: null,
        work_order_name: null,
        shipped_by: null,
        shipped_time: null,
        // บิลเคลมเป็นการจัดส่งใหม่ จึงรอเลขพัสดุใหม่หลังอนุมัติ
        tracking_number: null,
        requires_confirm_design: ref.requires_confirm_design !== false,
      }
      const items = claimDraftItems.map((r) => ({
        product_id: r.product_id,
        product_name: r.product_name,
        quantity: r.quantity,
        unit_price: r.unit_price,
        ink_color: r.ink_color,
        product_type: r.product_type,
        cartoon_pattern: r.cartoon_pattern,
        line_pattern: r.line_pattern,
        font: r.font,
        line_1: r.line_1,
        line_2: r.line_2,
        line_3: r.line_3,
        no_name_line: r.no_name_line,
        is_free: r.is_free,
        notes: r.notes,
        file_attachment: r.file_attachment,
        attachment_name: r.attachment_name,
      }))

      const refSnapshot = {
        bill_no: ref.bill_no,
        tracking_number: ref.tracking_number ?? null,
        price: ref.price,
        total_amount: ref.total_amount,
        shipping_cost: ref.shipping_cost,
        discount: ref.discount,
      }

      if (editingClaimDraftId) {
        // ส่งอนุมัติจากร่าง: อัปเดตร่าง draft -> pending
        const { data, error } = await supabase
          .from('or_claim_requests')
          .update({
            claim_type: selectedClaimType.trim(),
            supporting_url: normalizeClaimSupportingUrl(claimSupportingUrl),
            claim_description: claimDescription.trim(),
            proposed_snapshot: { order, items },
            ref_snapshot: refSnapshot,
            status: 'pending',
          })
          .eq('id', editingClaimDraftId)
          .eq('status', 'draft')
          .select('id')
        if (error) {
          if ((error as { code?: string }).code === '23505') {
            setMessageModal({ open: true, title: 'มีคำขอค้างอยู่', message: 'บิลนี้มีคำขอเคลมที่รออนุมัติอยู่แล้ว' })
            return
          }
          throw error
        }
        if (!data || data.length === 0) {
          setMessageModal({ open: true, title: 'ส่งไม่สำเร็จ', message: 'ไม่พบร่างนี้ (อาจถูกลบหรือส่งไปแล้ว)' })
          return
        }
      } else {
        const { error } = await supabase.from('or_claim_requests').insert({
          ref_order_id: ref.id,
          claim_type: selectedClaimType.trim(),
          supporting_url: normalizeClaimSupportingUrl(claimSupportingUrl),
          claim_description: claimDescription.trim(),
          proposed_snapshot: { order, items },
          ref_snapshot: refSnapshot,
          submitted_by: user?.id ?? null,
        })
        if (error) {
          if ((error as { code?: string }).code === '23505') {
            setMessageModal({
              open: true,
              title: 'มีคำขอค้างอยู่',
              message: 'บิลนี้มีคำขอเคลมที่รออนุมัติอยู่แล้ว',
            })
            return
          }
          throw error
        }
      }
      setClaimModalOpen(false)
      setMessageModal({
        open: true,
        title: 'ส่งคำขอแล้ว',
        message: 'รอฝ่ายบัญชีอนุมัติที่เมนู บัญชี → อนุมัติเคลม',
      })
      window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
    } catch (e: any) {
      console.error('Error submitting claim request:', e)
      setMessageModal({ open: true, title: 'เกิดข้อผิดพลาด', message: e?.message || 'ส่งคำขอเคลมไม่สำเร็จ' })
    } finally {
      setClaimConfirmSubmitting(false)
    }
  }

  /** บันทึกร่างเคลม (status draft) — บันทึกความคืบหน้าไว้ ไม่ต้องกรอกครบ ค่อยกลับมาส่งอนุมัติทีหลัง */
  async function handleClaimSaveDraft() {
    if (!selectedClaimRefOrder?.bill_no || !selectedClaimRefOrder?.id) {
      setMessageModal({ open: true, title: 'บันทึกร่างไม่ได้', message: 'กรุณาเลือกบิลอ้างอิงก่อน' })
      return
    }
    if (!selectedClaimType.trim()) {
      setMessageModal({ open: true, title: 'บันทึกร่างไม่ได้', message: 'กรุณาเลือกหัวข้อการเคลมก่อน' })
      return
    }
    setClaimDraftSaving(true)
    try {
      const ref = selectedClaimRefOrder
      const adminUser = user?.username ?? user?.email ?? ''
      const itemsTotal = claimDraftItems.reduce(
        (s, r) => s + (r.is_free ? 0 : (Number(r.quantity) || 0) * (Number(r.unit_price) || 0)),
        0,
      )
      const shipping = Number(claimShippingCost) || 0
      const order = {
        channel_code: ref.channel_code,
        customer_name: ref.customer_name || '',
        customer_address: ref.customer_address || '',
        channel_order_no: ref.channel_order_no ?? null,
        recipient_name: ref.recipient_name ?? null,
        scheduled_pickup_at: ref.scheduled_pickup_at ?? null,
        price: itemsTotal,
        shipping_cost: shipping,
        discount: 0,
        total_amount: itemsTotal + shipping,
        payment_method: ref.payment_method ?? null,
        promotion: ref.promotion ?? null,
        payment_date: ref.payment_date ?? null,
        payment_time: ref.payment_time ?? null,
        status: 'รอลงข้อมูล' as const,
        admin_user: adminUser,
        entry_date: new Date().toISOString().slice(0, 10),
        claim_type: selectedClaimType.trim(),
        claim_details: claimDescription.trim() || null,
        billing_details: ref.billing_details ?? null,
        packing_meta: null,
        work_order_name: null,
        shipped_by: null,
        shipped_time: null,
        // บิลเคลมเป็นการจัดส่งใหม่ จึงรอเลขพัสดุใหม่หลังอนุมัติ
        tracking_number: null,
        requires_confirm_design: ref.requires_confirm_design !== false,
      }
      const items = claimDraftItems.map((r) => ({
        product_id: r.product_id,
        product_name: r.product_name,
        quantity: r.quantity,
        unit_price: r.unit_price,
        ink_color: r.ink_color,
        product_type: r.product_type,
        cartoon_pattern: r.cartoon_pattern,
        line_pattern: r.line_pattern,
        font: r.font,
        line_1: r.line_1,
        line_2: r.line_2,
        line_3: r.line_3,
        no_name_line: r.no_name_line,
        is_free: r.is_free,
        notes: r.notes,
        file_attachment: r.file_attachment,
        attachment_name: r.attachment_name,
      }))
      const refSnapshot = {
        bill_no: ref.bill_no,
        tracking_number: ref.tracking_number ?? null,
        price: ref.price,
        total_amount: ref.total_amount,
        shipping_cost: ref.shipping_cost,
        discount: ref.discount,
      }

      if (editingClaimDraftId) {
        const { data, error } = await supabase
          .from('or_claim_requests')
          .update({
            claim_type: selectedClaimType.trim(),
            supporting_url: normalizeClaimSupportingUrl(claimSupportingUrl),
            claim_description: claimDescription.trim() || null,
            proposed_snapshot: { order, items },
            ref_snapshot: refSnapshot,
          })
          .eq('id', editingClaimDraftId)
          .eq('status', 'draft')
          .select('id')
        if (error) throw error
        if (!data || data.length === 0) {
          setMessageModal({ open: true, title: 'บันทึกไม่สำเร็จ', message: 'ไม่พบร่างนี้ (อาจถูกลบหรือส่งไปแล้ว)' })
          return
        }
      } else {
        const { data, error } = await supabase
          .from('or_claim_requests')
          .insert({
            ref_order_id: ref.id,
            claim_type: selectedClaimType.trim(),
            supporting_url: normalizeClaimSupportingUrl(claimSupportingUrl),
            claim_description: claimDescription.trim() || null,
            proposed_snapshot: { order, items },
            ref_snapshot: refSnapshot,
            submitted_by: user?.id ?? null,
            status: 'draft',
          })
          .select('id')
          .single()
        if (error) throw error
        if (data?.id) setEditingClaimDraftId(data.id as string)
      }
      setClaimModalOpen(false)
      setMessageModal({
        open: true,
        title: 'บันทึกร่างแล้ว',
        message: 'ดูและแก้ไขต่อได้ที่ บิลเคลม → บันทึกร่าง(เคลม)',
      })
      window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
    } catch (e: any) {
      console.error('Error saving claim draft:', e)
      setMessageModal({ open: true, title: 'เกิดข้อผิดพลาด', message: e?.message || 'บันทึกร่างไม่สำเร็จ' })
    } finally {
      setClaimDraftSaving(false)
    }
  }

  function addItem() {
    if (marketplaceCorrectionMode) return
    let insertAt = items.length
    while (insertAt > 0 && isSystemAutoGiftItem(items[insertAt - 1])) insertAt -= 1
    const lastItem = items.slice(0, insertAt).reverse().find((item) => !isSystemAutoGiftItem(item)) || null
    // Copy ชื่อสินค้า + product_id + ราคา/หน่วย จากแถวล่าสุด เพื่อกรอกบิลซ้ำได้เร็วขึ้น
    const newItem: Partial<OrderItem> =
      lastItem?.product_name || lastItem?.product_id
        ? {
            product_type: 'ชั้น1',
            quantity: 1,
            product_name: lastItem?.product_name ?? '',
            product_id: lastItem?.product_id ?? undefined,
            unit_price: lastItem?.unit_price ?? 0,
          }
        : { product_type: 'ชั้น1', quantity: 1 }
    const nextItems = [...items]
    nextItems.splice(insertAt, 0, newItem)
    setItems(nextItems)
    rebuildSearchTerms(nextItems)
  }

  function getCondoLayerCount(name?: string | null): number {
    if (!name) return 0
    const normalizedName = name.trim()
    const matched = products.find((p) => normalizeProductName(p.product_name) === normalizeProductName(normalizedName))
    const category = (matched?.product_category || '').trim().toUpperCase()
    if (category === 'CONDO STAMP 2FL') return 2
    if (category === 'CONDO STAMP 3FL') return 3
    if (category === 'CONDO STAMP 5FL') return 5
    return 0
  }

  function isCondoProduct(name?: string | null) {
    return getCondoLayerCount(name) > 0
  }

  function isCondoItem(item: Partial<OrderItem>) {
    if (item.is_detail_row === true || !!item.parent_item_id) return true
    const product = products.find((p) =>
      String(p.id) === String(item.product_id || '') ||
      normalizeProductName(p.product_name) === normalizeProductName(item.product_name),
    )
    const category = String(product?.product_category || '').trim().toUpperCase()
    return category.startsWith('CONDO STAMP') || String(item.product_name || '').trim().startsWith('ตรายางคอนโด')
  }

  function getCondoLayerOptions(item: Partial<OrderItem>) {
    const configuredCount = getCondoLayerCount(item.product_name)
    const sameProductLayerCount = items.reduce((max, candidate) => {
      if (String(candidate.product_id || '') !== String(item.product_id || '')) return max
      const layer = Number(String(candidate.product_type || '').replace(/\D/g, '')) || 0
      return Math.max(max, layer)
    }, 0)
    const layerCount = Math.max(configuredCount, sameProductLayerCount, 1)
    return Array.from({ length: Math.min(layerCount, 5) }, (_, layer) => `ชั้น${layer + 1}`)
  }

  /** ตรวจว่าแถวนี้เป็นแถวย่อยของสินค้าคอนโด (ชั้น2-5) ที่ต้องล็อคราคา/หน่วย */
  function isCondoSubRow(item: Partial<OrderItem>) {
    return item.is_detail_row === true || (isCondoProduct(item.product_name) && item.product_type !== 'ชั้น1')
  }

  function normalizeProductName(value?: string | null) {
    return (value || '').toLowerCase().trim().replace(/\s+/g, ' ')
  }

  function findMatchedProduct(inputValue: string) {
    const search = normalizeProductName(inputValue)
    if (!search) return null
    return (
      products.find((p) => normalizeProductName(p.product_name) === search) ||
      products.find((p) => normalizeProductName(p.product_code || '') === search) ||
      null
    )
  }

  function getStockSnapshot(productId?: string | null): ProductStockSnapshot {
    if (!productId) {
      return { on_hand: 0, reserved: 0, safety_stock: 0, available_to_sell: 0 }
    }
    return (
      productStockMap[String(productId)] || {
        on_hand: 0,
        reserved: 0,
        safety_stock: 0,
        available_to_sell: 0,
      }
    )
  }

  function validateItemsAgainstStock(itemsToValidate: Partial<OrderItem>[]): string[] {
    const requestedByProduct = new Map<string, { productName: string; qty: number }>()

    itemsToValidate.forEach((item) => {
      if (!item.product_id) return
      if (isCondoSubRow(item)) return
      const qty = Number(item.quantity || 0)
      if (!Number.isFinite(qty) || qty <= 0) return
      const key = String(item.product_id)
      const existing = requestedByProduct.get(key)
      if (existing) {
        existing.qty += qty
      } else {
        requestedByProduct.set(key, {
          productName: item.product_name || key,
          qty,
        })
      }
    })

    const errors: string[] = []
    requestedByProduct.forEach((requested, productId) => {
      const stock = getStockSnapshot(productId)
      const available = Number(stock.available_to_sell || 0)
      if (available <= 0) {
        errors.push(
          `${requested.productName}: คงเหลือขายได้ 0`
        )
        return
      }
      if (requested.qty > available) {
        errors.push(
          `${requested.productName}: ต้องการ ${requested.qty.toLocaleString()} แต่คงเหลือขายได้ ${available.toLocaleString()}`
        )
      }
    })

    return errors
  }

  function ensureCondoRows(index: number, product: Product) {
    const layerCount = getCondoLayerCount(product.product_name)
    const layers = Array.from({ length: layerCount }, (_, i) => `ชั้น${i + 1}`)
    if (layers.length === 0) return

    // คำนวณ items ใหม่จาก items ปัจจุบันโดยตรง (ไม่ใช้ functional updater)
    // เพื่อให้ได้ผลลัพธ์ทันทีสำหรับ rebuild productSearchTerm
    const next = [...items]
    const oldItem = next[index]
    const parentId = oldItem.id || crypto.randomUUID()

    next[index] = {
      ...next[index],
      id: parentId,
      product_id: product.id,
      product_name: product.product_name,
      product_type: layers[0],
      is_detail_row: false,
      parent_item_id: null,
    }

    // ตรวจว่าแถวถัดไปเป็นแถวย่อยของคอนโดตัวใหม่ครบ 4 แถวแล้วหรือไม่
    const already = layers.slice(1).every((layer, offset) => {
      const row = next[index + 1 + offset]
      return (
        row &&
        (String(row.product_id || '') === String(product.id) || row.product_name === product.product_name) &&
        (row.product_type || 'ชั้น1') === layer
      )
    })

    if (already) {
      layers.slice(1).forEach((_, offset) => {
        const rowIndex = index + 1 + offset
        next[rowIndex] = {
          ...next[rowIndex],
          id: next[rowIndex].id || crypto.randomUUID(),
          is_detail_row: true,
          parent_item_id: parentId,
          unit_price: 0,
        }
      })
      setItems(next)
      rebuildSearchTerms(next)
      return
    }

    // ลบแถวย่อยคอนโดเก่า (ถ้ามี) ที่อยู่ถัดจาก index
    // กรณีเปลี่ยนจากคอนโดตัวหนึ่งเป็นอีกตัว หรือแก้ไขรายการเดิมที่เคยเป็นคอนโด
    let oldSubCount = 0
    if (isCondoProduct(oldItem.product_name)) {
      for (let i = index + 1; i < next.length && i <= index + 4; i++) {
        const sub = next[i]
        if (
          isCondoProduct(sub.product_name) &&
          sub.product_type !== 'ชั้น1' &&
          (String(sub.product_id || '') === String(oldItem.product_id || '') || sub.product_name === oldItem.product_name)
        ) {
          oldSubCount++
        } else {
          break
        }
      }
    }
    if (oldSubCount > 0) {
      next.splice(index + 1, oldSubCount)
    }

    // แทรกแถวย่อย ชั้น2-5 ใหม่
    const newRows = layers.slice(1).map((layer) => ({
      id: crypto.randomUUID(),
      product_id: product.id,
      product_name: product.product_name,
      product_type: layer,
      quantity: 1,
      unit_price: 0,
      is_detail_row: true,
      parent_item_id: parentId,
    }))
    next.splice(index + 1, 0, ...newRows)

    // set ทั้ง items และ productSearchTerm พร้อมกัน (React จะ batch ให้ render ครั้งเดียว)
    setItems(next)
    rebuildSearchTerms(next)
  }

  /** rebuild productSearchTerm ให้ตรงกับ items ปัจจุบัน */
  function rebuildSearchTerms(newItems: Partial<OrderItem>[]) {
    const terms: { [key: number]: string } = {}
    newItems.forEach((it, i) => { terms[i] = it.product_name || '' })
    setProductSearchTerm(terms)
  }

  /** ลบเฉพาะแถวรายละเอียดของสินค้าหลัก โดยคงแถวหลักไว้ */
  function withoutDetailRowsForParent(source: Partial<OrderItem>[], parentIndex: number) {
    const parent = source[parentIndex]
    if (!parent) return source
    const parentId = parent.id
    return source.filter((row, index) => {
      if (index === parentIndex) return true
      if (parentId && row.parent_item_id === parentId) return false
      // fallback สำหรับข้อมูลเก่าก่อนมี parent_item_id: ลบแถวชั้นที่ต่อจากแถวหลักในชุดเดียวกัน
      if (index > parentIndex && index <= parentIndex + 5 && isCondoSubRow(row)) {
        return !(
          String(row.product_id || '') === String(parent.product_id || '') ||
          row.product_name === parent.product_name
        )
      }
      return true
    })
  }

  function isNewCondoCategoryItem(item: Partial<OrderItem>): boolean {
    const product = products.find((p) =>
      String(p.id) === String(item.product_id || '') ||
      normalizeProductName(p.product_name) === normalizeProductName(item.product_name),
    )
    const category = (product?.product_category || '').trim().toUpperCase()
    return category === 'CONDO STAMP 2FL' || category === 'CONDO STAMP 3FL' || category === 'CONDO STAMP 5FL'
  }

  function itemGroupNumber(targetIndex: number): number {
    let group = 0
    for (let i = 0; i <= targetIndex; i++) {
      const row = items[i]
      if (!isNewCondoCategoryItem(row) || !isCondoSubRow(row)) group += 1
    }
    return group
  }

  /** เลขลำดับแบบชุด-ชั้น เช่น 1-1, 1-2 และสินค้าปกติเป็น 2 */
  function itemDisplayNumber(targetIndex: number): string {
    const currentGroup = itemGroupNumber(targetIndex)
    const target = items[targetIndex]
    if (!isNewCondoCategoryItem(target)) return String(currentGroup)
    const isDetail = isCondoSubRow(target)
    const hasDetails = !isDetail && items.some((row) => row.parent_item_id === target.id)
    if (!isDetail && !hasDetails) return String(currentGroup)
    const layer = Number(String(target.product_type || 'ชั้น1').replace(/\D/g, '')) || 1
    return `${currentGroup}-${layer}`
  }

  function itemGroupRowClass(index: number): string {
    const row = items[index]
    const isCondoGroup = isNewCondoCategoryItem(row)
    if (!isCondoGroup) return ''
    const palettes = [
      'bg-sky-50/80',
      'bg-violet-50/80',
      'bg-amber-50/80',
      'bg-emerald-50/80',
    ]
    const group = itemGroupNumber(index)
    const previousSameGroup = index > 0 && itemGroupNumber(index - 1) === group
    const nextSameGroup = index < items.length - 1 && itemGroupNumber(index + 1) === group
    return `${palettes[(group - 1) % palettes.length]} ${previousSameGroup ? '' : 'border-t-2 border-t-slate-400'} ${nextSameGroup ? '' : 'border-b-2 border-b-slate-400'}`
  }

  function removeItem(index: number) {
    if (marketplaceCorrectionMode) return
    const item = items[index]
    const allBonusNames = new Set(Object.values(PLASTIC_INK_BONUS_MAP).map(b => b.product_name))

    // ---- กรณีสินค้าคอนโด: ลบแถว ชั้น1 พร้อมแถวย่อย ชั้น2-5 ----
    if (isCondoProduct(item.product_name) && item.product_type === 'ชั้น1') {
      const indicesToRemove = new Set([index])
      for (let i = index + 1; i < items.length && i <= index + 4; i++) {
        const sub = items[i]
        if (
          isCondoProduct(sub.product_name) &&
          sub.product_type !== 'ชั้น1' &&
          (String(sub.product_id || '') === String(item.product_id || '') || sub.product_name === item.product_name)
        ) {
          indicesToRemove.add(i)
        } else {
          break
        }
      }
      const newItems = items.filter((_, i) => !indicesToRemove.has(i))
      setItems(newItems)
      rebuildSearchTerms(newItems)
      return
    }

    // ---- กรณีแถวย่อยคอนโด (ชั้น2-5): ลบทั้งกลุ่ม ชั้น1-5 ----
    if (isCondoProduct(item.product_name) && item.product_type !== 'ชั้น1') {
      let parentIndex = -1
      for (let i = index - 1; i >= 0; i--) {
        if (
          isCondoProduct(items[i].product_name) &&
          items[i].product_type === 'ชั้น1' &&
          (String(items[i].product_id || '') === String(item.product_id || '') || items[i].product_name === item.product_name)
        ) {
          parentIndex = i
          break
        }
      }
      if (parentIndex >= 0) {
        const indicesToRemove = new Set([parentIndex])
        for (let i = parentIndex + 1; i < items.length && i <= parentIndex + 4; i++) {
          const sub = items[i]
          if (
            isCondoProduct(sub.product_name) &&
            sub.product_type !== 'ชั้น1' &&
            (String(sub.product_id || '') === String(items[parentIndex].product_id || '') || sub.product_name === items[parentIndex].product_name)
          ) {
            indicesToRemove.add(i)
          } else {
            break
          }
        }
        const newItems = items.filter((_, i) => !indicesToRemove.has(i))
        setItems(newItems)
        rebuildSearchTerms(newItems)
        return
      }
    }

    // ---- กรณีปกติ (ไม่ใช่คอนโด) ----
    // ตรวจว่าแถวถัดไปเป็นแถวแถมหมึกพลาสติกหรือไม่
    const nextItem = items[index + 1]
    let removeBonus = false
    if (nextItem && (nextItem as { is_free?: boolean }).is_free) {
      const nextProduct = products.find(p => p.id === nextItem.product_id)
      if (nextProduct && allBonusNames.has(nextProduct.product_name)) {
        removeBonus = true
      }
    }
    // ตรวจว่าแถวที่จะลบเป็นแถวแถมหมึกพลาสติกเองหรือไม่ → ถ้าใช่ ลบแค่แถวเดียว
    let newItems: Partial<OrderItem>[]
    if ((item as { is_free?: boolean }).is_free) {
      newItems = items.filter((_, i) => i !== index)
    } else if (removeBonus) {
      newItems = items.filter((_, i) => i !== index && i !== index + 1)
    } else {
      newItems = items.filter((_, i) => i !== index)
    }
    setItems(newItems)
    rebuildSearchTerms(newItems)
  }

  function updateItem(index: number, field: keyof OrderItem, value: any) {
    if (itemCorrectionLocked(index, field)) return
    if (marketplaceQuantityLocked && field === 'quantity') return
    if (order?.source_marketplace_order_id && (field === 'product_id' || field === 'product_name')) return
    setItems((prev) => {
      const newItems = [...prev]
    const nextItem = { ...newItems[index], [field]: value }
    // เมื่อทำเครื่องหมายว่าเป็นของฟรี ให้ล็อคราคา/หน่วยเป็น 0 เสมอ
    if ((nextItem as { is_free?: boolean }).is_free) {
      nextItem.unit_price = 0
    }
    newItems[index] = nextItem
      return newItems
    })
  }

  function updateItemFields(index: number, fields: Partial<OrderItem>) {
    setItems((prev) => {
      const newItems = [...prev]
    const proposedItem = { ...newItems[index], ...fields }
    const nextItem = marketplaceCorrectionMode ? preserveUnflaggedMarketplaceFields(newItems[index], proposedItem, reviewErrorFieldsByItem?.[index], reviewErrorFields) : proposedItem
    if (marketplaceQuantityLocked) nextItem.quantity = newItems[index].quantity
    if (order?.source_marketplace_order_id) {
      nextItem.product_id = newItems[index].product_id
      nextItem.product_name = newItems[index].product_name
    }
    // กันไม่ให้แถวของฟรีถูกเซ็ตราคาเป็นค่ามากกว่า 0 จาก flow อื่น
    if ((nextItem as { is_free?: boolean }).is_free) {
      nextItem.unit_price = 0
    }
    newItems[index] = nextItem
      return newItems
    })
  }

  function getProductCategoryForItem(item: Partial<OrderItem>) {
    if (!item.product_id) return null
    const product = products.find((p) => p.id === item.product_id)
    return product?.product_category?.trim() || null
  }

  function isSystemAutoGiftItem(item: Partial<OrderItem>): boolean {
    return isTubeAutoGiftItem(item, products) || isJumboSharpenerAutoGiftItem(item, products) || isPlasticInkAutoGiftItem(item, products)
  }

  function getPatternByName(name: string) {
    const search = name.trim().toLowerCase()
    return cartoonPatterns.find((p) => p.pattern_name?.trim().toLowerCase() === search) || null
  }

  function getLineCountForPattern(name: string | null | undefined) {
    if (!name) return null
    const pattern = getPatternByName(name)
    return pattern?.line_count ?? null
  }

  /** ลิมิตสำหรับแสดงเตือนบนบิล — null/0 = ไม่จำกัด */
  function getEffectiveLineCharLimit(pattern: CartoonPattern | null, line: 1 | 2 | 3): number | null {
    if (!pattern) return null
    const raw =
      line === 1 ? pattern.line_1_max_chars : line === 2 ? pattern.line_2_max_chars : pattern.line_3_max_chars
    if (raw == null || raw === 0) return null
    return raw
  }

  function applyLineCountToItem(index: number, lineCount: number | null) {
    if (marketplaceCorrectionMode) return
    if (lineCount == null) return
    const updates: Partial<OrderItem> = {}
    if (lineCount === 0) {
      updates.line_1 = ''
      updates.line_2 = ''
      updates.line_3 = ''
    } else if (lineCount <= 1) {
      updates.line_2 = ''
      updates.line_3 = ''
    } else if (lineCount === 2) {
      updates.line_3 = ''
    }
    if (Object.keys(updates).length > 0) {
      updateItemFields(index, updates)
    }
  }

  function handleLine1Paste(startIndex: number, text: string): boolean {
    const lines = text
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0)

    // บรรทัดเดียวให้ทำงานแบบ paste ปกติ
    if (lines.length <= 1) return false

    // กันกรณีฟอร์มเป็นโหมดอ่านอย่างเดียว
    if (marketplaceCorrectionMode || readOnly || viewOnly || billEditScope === 'nameLinesOnly') return true

    const newItems = [...items]
    let rowIndex = startIndex
    let lineIndex = 0

    while (rowIndex < newItems.length && lineIndex < lines.length) {
      const row = newItems[rowIndex]
      const lineLimit = getLineCountForPattern(row.cartoon_pattern)
      const blocked =
        !isFieldEnabled(rowIndex, 'line_1') ||
        !!(row as { no_name_line?: boolean }).no_name_line ||
        (lineLimit != null && lineLimit < 1)

      if (!blocked) {
        newItems[rowIndex] = { ...row, line_1: lines[lineIndex] }
        lineIndex += 1
      }
      rowIndex += 1
    }

    setItems(newItems)
    return true
  }

  function getFilteredPatterns(category: string | null, searchTerm: string) {
    const searchLower = searchTerm.trim().toLowerCase()
    let list = cartoonPatterns
    if (category) {
      list = list.filter((p) => {
        const cats = p.product_categories
        if (Array.isArray(cats) && cats.length > 0) {
          return cats.some((c) => (c || '').trim() === category)
        }
        return (p.product_category || '').trim() === category
      })
    }
    if (searchLower) {
      list = list.filter((p) => (p.pattern_name || '').toLowerCase().includes(searchLower))
    }
    return list.slice().sort((a, b) => (a.pattern_name || '').localeCompare(b.pattern_name || ''))
  }

  /** โหมดดูอย่างเดียว (ตรวจสอบแล้ว/ยกเลิก): บล็อกทุกฟิลด์และป้องกันการลบสลิป */
  const formDisabled = readOnly || viewOnly || nameLinesOnlyMode || marketplaceCorrectionMode
  const paymentVatRate = order?.billing_details?.vat_rate ?? 7
  const paymentSummary = calculateWithholding(Math.max(0, Number(formData.total_amount) || 0), withholdingRequested, paymentVatRate)
  const limitedReferenceFieldsEnabled = (nameLinesOnlyMode || marketplaceCorrectionMode) && !readOnly && !viewOnly
  const limitedProductionFieldsEnabled = (nameLinesOnlyMode || marketplaceCorrectionMode) && !readOnly && !viewOnly
  const limitedShippingFieldsEnabled = nameLinesOnlyMode && !readOnly && !viewOnly
  const shippingFieldDisabled = isCustomerAddressDisabled() || (formDisabled && !limitedShippingFieldsEnabled)
  const showExpressReceiptField = Boolean(
    order?.requires_express_receipt_number ||
    formData.express_receipt_number.trim() ||
    order?.express_receipt_number?.trim(),
  )

  useImperativeHandle(
    ref,
    () => ({
      submitBillEdit: (targetStatus: OrderStatus) => {
        billEditTargetStatusRef.current = targetStatus
        formElementRef.current?.requestSubmit()
      },
      getNameLinesPayload: (): OrderFormNameLinePayload[] =>
        items
          .filter((it) => it.item_uid != null && String(it.item_uid).trim() !== '')
          .map((it) => ({
            item_uid: String(it.item_uid),
            line_1: it.line_1 != null && String(it.line_1).trim() !== '' ? String(it.line_1) : null,
            line_2: it.line_2 != null && String(it.line_2).trim() !== '' ? String(it.line_2) : null,
            line_3: it.line_3 != null && String(it.line_3).trim() !== '' ? String(it.line_3) : null,
          })),
      getLimitedEditPayload: (): OrderFormLimitedEditPayload => ({
        channel_order_no: marketplaceOrderNumberLocked ? order?.channel_order_no ?? null : formData.channel_order_no.trim() || null,
        tracking_number: isCurrentBillSelfPickup() ? null : formData.tracking_number.trim() || null,
        express_receipt_number: formData.express_receipt_number.trim() || null,
        shipping: {
          customer_name: formData.customer_name.trim() || null,
          recipient_name: formData.recipient_name.trim() || null,
          customer_address: formData.customer_address.trim() || null,
          address_line: formData.address_line.trim() || null,
          sub_district: formData.sub_district.trim() || null,
          district: formData.district.trim() || null,
          province: formData.province.trim() || null,
          postal_code: formData.postal_code.trim() || null,
          mobile_phone: formData.mobile_phone.trim() || null,
        },
        lines: items
          .filter((it) => it.item_uid != null && String(it.item_uid).trim() !== '')
          .map((it) => ({
            item_uid: String(it.item_uid),
            ink_color: it.ink_color != null && String(it.ink_color).trim() !== '' ? String(it.ink_color) : null,
            product_type: it.product_type != null && String(it.product_type).trim() !== '' ? String(it.product_type) : null,
            cartoon_pattern: it.cartoon_pattern != null && String(it.cartoon_pattern).trim() !== '' ? String(it.cartoon_pattern) : null,
            font: it.font != null && String(it.font).trim() !== '' ? String(it.font) : null,
            no_name_line: !!it.no_name_line,
            line_1: it.line_1 != null && String(it.line_1).trim() !== '' ? String(it.line_1) : null,
            line_2: it.line_2 != null && String(it.line_2).trim() !== '' ? String(it.line_2) : null,
            line_3: it.line_3 != null && String(it.line_3).trim() !== '' ? String(it.line_3) : null,
          })),
      }),
    }),
    [channelMeta, formData.channel_code, formData.channel_order_no, formData.express_receipt_number, formData.tracking_number, items, marketplaceOrderNumberLocked, order?.channel_order_no, order?.tracking_number, order?.fulfillment_method],
  )

  useEffect(() => {
    if (!usesDiscountApproval || !order?.id) return
    const channel = supabase.channel(`sales-discount-form-${order.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'or_sales_discount_requests', filter: `order_id=eq.${order.id}` }, () => window.dispatchEvent(new CustomEvent('discount-approval-refresh')))
      .subscribe()
    return () => { void supabase.removeChannel(channel) }
  }, [order?.id, usesDiscountApproval])

  const discountPreviewKey = JSON.stringify(discountPreview())
  useEffect(() => {
    let cancelled = false
    const refresh = async () => {
      if (!usesDiscountApproval || Number(formData.discount || 0) <= 0) { if (!cancelled) { setDiscountCheck(null); setDiscountCheckError('') }; return }
      try {
        const result = await checkSalesDiscount(order?.id || null, JSON.parse(discountPreviewKey) as DiscountPreview)
        if (!cancelled) { setDiscountCheck(result); setDiscountCheckError('') }
      } catch (error) { if (!cancelled) { setDiscountCheck(null); setDiscountCheckError((error as Error).message) } }
    }
    const timer = setTimeout(() => void refresh(), 300)
    window.addEventListener('discount-approval-refresh', refresh)
    return () => { cancelled = true; clearTimeout(timer); window.removeEventListener('discount-approval-refresh', refresh) }
  }, [discountPreviewKey, order?.id, usesDiscountApproval, formData.discount])

  const coverProduct = products.find((product) => product.product_code === COVER_PRODUCT_CODE)

  return (
    <>
    <Modal open={discountRequestOpen} onClose={() => { if (!loading) setDiscountRequestOpen(false) }} contentClassName="max-w-lg" ariaLabelledby="sales-discount-request-title">
      <div className="space-y-4 p-6"><h3 id="sales-discount-request-title" className="pr-8 text-xl font-bold">ขออนุมัติส่วนลดบิลขาย</h3>
        <p>ส่วนลด {Number(discountPreview().header.discount).toLocaleString('th-TH')} บาท · ยอดสุทธิ {Number(discountPreview().header.total_amount).toLocaleString('th-TH')} บาท</p>
        <label className="block">เหตุผลขอส่วนลด (บังคับ)<textarea disabled={loading} value={discountReason} onChange={e => setDiscountReason(e.target.value)} rows={3} className="mt-1 w-full rounded-xl border p-3" /></label>
        <p className="text-sm text-slate-600">ระบบจะบันทึกข้อมูลปัจจุบันและส่งให้ superadmin อนุมัติ ก่อนยืนยันข้อมูลครบ</p>
        <button type="button" disabled={loading || !discountReason.trim()} onClick={() => void handleSubmitInternal(items, 'รอลงข้อมูล', false, discountReason.trim())} className="rounded-xl bg-amber-500 px-4 py-2 font-bold text-white disabled:opacity-50">{loading ? 'กำลังส่ง...' : 'บันทึกและส่งคำขอ'}</button>
      </div>
    </Modal>
    <form ref={formElementRef} onSubmit={handleSubmit} className="relative space-y-6">
      {order && <button
        type="button"
        onClick={onCancel}
        disabled={loading}
        aria-label="ปิดหน้าต่างบิล"
        title="ปิดหน้าต่าง"
        className="absolute right-3 top-3 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-red-600 text-white shadow-md transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" className="block h-5 w-5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>}
      <div className={`bg-white p-6 rounded-lg shadow ${order ? 'pr-16' : ''}`}>
        {reviewRemarks && (
          <div className="mb-4 p-4 bg-red-50 border-2 border-red-300 rounded-lg">
            <p className="text-sm font-semibold text-red-800 mb-1">หมายเหตุ (รายการที่ต้องแก้ไข):</p>
            <p className="text-red-900 whitespace-pre-wrap">{reviewRemarks}</p>
          </div>
        )}
        {nameLinesOnlyMode && order && (
          <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900">
            <strong>แก้ไขข้อมูลผลิตและข้อมูลจัดส่ง</strong> — แก้ชื่อผู้รับ เบอร์โทร ที่อยู่ เลขอ้างอิง สีหมึก ลาย ฟอนต์ ไม่รับชื่อ บรรทัด 1–3 และชั้นสำหรับตรายางคอนโดได้จนกว่าจะจัดส่ง
          </div>
        )}
        <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
          <h3 className="text-xl font-bold">ข้อมูลลูกค้า</h3>
          <div className="flex items-center gap-3 flex-wrap">
            {/* ช่องทาง + สร้างบิล — อยู่บรรทัดเดียวกัน */}
            <select
              value={formData.channel_code}
              onChange={(e) => setFormData({ ...formData, channel_code: e.target.value })}
              disabled={formDisabled || !!order?.bill_no}
              required
              className={`w-48 px-3 py-2 border rounded-lg text-sm ${
                (formDisabled || !!order?.bill_no) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''
              }`}
            >
              <option value="">-- เลือกช่องทาง --</option>
              {visibleChannels.map((ch) => (
                <option key={ch.channel_code} value={ch.channel_code}>
                  {ch.channel_name}
                </option>
              ))}
            </select>
            {!formDisabled && (
              <>
                {!order?.bill_no && (
                  <button
                    type="button"
                    disabled={creatingBill}
                    onClick={async () => {
                      if (!formData.channel_code || formData.channel_code.trim() === '') {
                        setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเลือกช่องทางก่อนสร้างเลขบิล' })
                        return
                      }
                      setCreatingBill(true)
                      try {
                        const billNo = await generateBillNo(formData.channel_code)
                        const adminUser = user?.username ?? user?.email ?? ''
                        const { data: newOrder, error } = await supabase
                          .from('or_orders')
                          .insert({
                            channel_code: formData.channel_code.trim(),
                            bill_no: billNo,
                            status: 'รอลงข้อมูล',
                            customer_name: formData.customer_name?.trim() || '',
                            customer_address: formData.customer_address?.trim() || '',
                            admin_user: adminUser,
                            entry_date: new Date().toISOString().slice(0, 10),
                            requires_confirm_design: false,
                          })
                          .select()
                          .single()
                        if (error) throw error
                        // แจ้ง Sidebar ให้อัปเดตตัวเลขเมนูทันที
                        window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
                        if (onOpenOrder) onOpenOrder(newOrder as Order)
                      } catch (e: any) {
                        setMessageModal({ open: true, title: 'เกิดข้อผิดพลาด', message: e?.message || 'สร้างบิลไม่สำเร็จ' })
                      } finally {
                        setCreatingBill(false)
                      }
                    }}
                    className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50"
                  >
                    {creatingBill ? 'กำลังสร้าง...' : 'สร้างบิล'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setClaimModalOpen(true)}
                  className="px-4 py-2 bg-amber-500 text-white rounded-lg hover:bg-amber-600"
                >
                  เคลม
                </button>
              </>
            )}
            <span className="font-bold text-gray-700">
              ผู้สร้างบิล: {order?.admin_user ?? user?.username ?? user?.email ?? '-'}
              {order?.last_edited_by && (
                <span className="ml-3 font-medium text-gray-500">
                  ผู้แก้ไขล่าสุด: {order.last_edited_by}
                </span>
              )}
            </span>
            {order?.bill_no && (
              <div className="text-right flex items-center gap-2 justify-end">
                <span className="text-sm text-gray-500">เลขบิล:</span>
                <span className="text-lg font-bold text-blue-600">
                  {order.bill_no}
                </span>
                {(order.claim_type != null || order.bill_no.toString().startsWith('REQ')) && (
                  <span className="px-2 py-0.5 text-xs font-medium rounded bg-amber-100 text-amber-800 border border-amber-200">
                    เคลม
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
        {/* แถวที่ 2: ที่อยู่ลูกค้า (ซ้าย) | ชื่อช่องทาง/เลขคำสั่งซื้อ + เลขพัสดุ (ขวา) — ซ่อนเมื่อยังไม่สร้างบิล */}
        {!order?.bill_no && !formDisabled && !CHANNELS_SKIP_CUSTOMER_FIELDS.includes(formData.channel_code) && (
          <div className="mt-4 p-4 bg-gray-50 border border-dashed border-gray-300 rounded-lg text-center text-gray-500 text-sm">
            กรุณาเลือกช่องทาง แล้วกด <span className="font-semibold text-blue-600">สร้างบิล</span> เพื่อกรอกข้อมูลที่อยู่ลูกค้า
          </div>
        )}
        {!CHANNELS_SKIP_CUSTOMER_FIELDS.includes(formData.channel_code) && (
        <div className={`mt-4 grid grid-cols-1 md:grid-cols-2 gap-4 ${!order?.bill_no && !formDisabled ? 'hidden' : ''}`}>
          {/* ที่อยู่ลูกค้า — ฝั่งซ้าย */}
          <div>
            <div className="flex items-center gap-2 mb-1">
              <label className="block text-sm font-medium">ที่อยู่ลูกค้า</label>
              <button
                type="button"
                onClick={() => handleAutoFillAddress()}
                disabled={shippingFieldDisabled || autoFillAddressLoading}
                className="text-sm px-2 py-1 rounded bg-blue-100 text-blue-700 hover:bg-blue-200 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {autoFillAddressLoading ? 'กำลังแยก...' : 'Auto fill'}
              </button>
              <span className="text-xs text-gray-400">วางแล้วแยกให้อัตโนมัติ</span>
            </div>
            <textarea
              value={formData.customer_address}
              onChange={(e) => setFormData({ ...formData, customer_address: e.target.value })}
              onPaste={(e) => {
                // วางแล้วเรียก Auto fill อัตโนมัติ — คำนวณค่าหลังวาง (แทนที่ช่วงที่ select อยู่) เพราะ state ยังไม่อัปเดตตอน onPaste
                const pasted = e.clipboardData.getData('text')
                if (!pasted.trim()) return
                const el = e.currentTarget
                const next = el.value.slice(0, el.selectionStart ?? el.value.length) + pasted + el.value.slice(el.selectionEnd ?? el.value.length)
                void handleAutoFillAddress(next)
              }}
              placeholder="วางที่อยู่พร้อมเบอร์โทรทั้งหมด แล้วแยกข้อมูลให้อัตโนมัติ"
              required={!isCustomerAddressDisabled()}
              disabled={shippingFieldDisabled}
              rows={5}
              className={`min-h-36 w-full resize-y px-3 py-2 border rounded-lg ${shippingFieldDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${reviewErrorFields?.address ? 'ring-2 ring-red-500 border-red-500' : ''}`}
            />
            <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {(shouldShowChannelName() || CHANNELS_SHOW_ORDER_NO.includes(formData.channel_code)) && (
                <div className="sm:col-span-2 lg:col-span-3">
                  <label className="block text-xs text-gray-500 mb-0.5">ชื่อลูกค้า</label>
                  <input
                    type="text"
                    value={shouldShowChannelName() ? formData.recipient_name : formData.customer_name}
                    onChange={(e) => {
                      if (shouldShowChannelName()) {
                        setFormData({ ...formData, recipient_name: e.target.value })
                      } else {
                        setFormData({ ...formData, customer_name: e.target.value })
                      }
                    }}
                    required={CHANNELS_SHOW_ORDER_NO.includes(formData.channel_code) && !CHANNELS_COMPLETE_TO_VERIFIED.includes(formData.channel_code)}
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${reviewErrorFields?.customer_name ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                  />
                </div>
              )}
              <div>
                <label className="block text-xs text-gray-500 mb-0.5">ที่อยู่</label>
                <input
                  type="text"
                  value={formData.address_line}
                  onChange={(e) => setFormData({ ...formData, address_line: e.target.value })}
                  disabled={shippingFieldDisabled}
                  className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-0.5">แขวง/ตำบล</label>
                {subDistrictOptions.length > 0 ? (
                  <select
                    value={(() => {
                      const i = subDistrictOptions.findIndex((o) => o.subDistrict === formData.sub_district)
                      return i >= 0 ? String(i) : ''
                    })()}
                    onChange={(e) => {
                      const v = e.target.value
                      if (v === '') return
                      const i = parseInt(v, 10)
                      const o = subDistrictOptions[i]
                      if (o) setFormData((prev) => ({ ...prev, sub_district: o.subDistrict, district: o.district }))
                    }}
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                  >
                    <option value="">-- เลือกแขวง/ตำบล --</option>
                    {subDistrictOptions.map((o, i) => (
                      <option key={i} value={i}>{o.subDistrict}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={formData.sub_district}
                    onChange={(e) => setFormData({ ...formData, sub_district: e.target.value })}
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                  />
                )}
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-0.5">เขต/อำเภอ</label>
                {subDistrictOptions.length > 0 ? (
                  <select
                    value={formData.district}
                    onChange={(e) => setFormData({ ...formData, district: e.target.value })}
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                  >
                    <option value="">-- เลือกเขต/อำเภอ --</option>
                    {Array.from(new Set(
                      (formData.sub_district
                        ? subDistrictOptions.filter((o) => o.subDistrict === formData.sub_district)
                        : subDistrictOptions
                      ).map((o) => o.district).filter(Boolean)
                    )).map((d) => (
                      <option key={d} value={d}>{d}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={formData.district}
                    onChange={(e) => setFormData({ ...formData, district: e.target.value })}
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                  />
                )}
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-0.5">จังหวัด</label>
                <input
                  type="text"
                  value={formData.province}
                  onChange={(e) => setFormData({ ...formData, province: e.target.value })}
                  disabled={shippingFieldDisabled}
                  className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-0.5">รหัสไปรษณีย์</label>
                <input
                  type="text"
                  value={formData.postal_code}
                  onChange={(e) => setFormData({ ...formData, postal_code: e.target.value })}
                  disabled={shippingFieldDisabled}
                  className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-0.5">เบอร์โทรมือถือ</label>
                {mobilePhoneCandidates.length > 1 ? (
                  <select
                    value={formData.mobile_phone}
                    onChange={(e) => setFormData({ ...formData, mobile_phone: e.target.value })}
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                  >
                    {mobilePhoneCandidates.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={formData.mobile_phone}
                    onChange={(e) => {
                      setFormData({ ...formData, mobile_phone: e.target.value })
                      if (mobilePhoneCandidates.length > 0) setMobilePhoneCandidates([])
                    }}
                    placeholder="0 ตามด้วย 9 หลัก (06-09)"
                    disabled={shippingFieldDisabled}
                    className={`w-full px-2 py-1.5 text-sm border rounded ${shippingFieldDisabled ? 'bg-gray-100' : ''}`}
                  />
                )}
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-4">
            {/* ชื่อช่องทาง / เลขคำสั่งซื้อ — แสดงเฉพาะหลังสร้างบิล */}
            {shouldShowChannelName() && (
              <div>
                <label className="block text-sm font-medium mb-1">ชื่อช่องทาง</label>
                <input
                  type="text"
                  value={formData.customer_name}
                  onChange={(e) => setFormData({ ...formData, customer_name: e.target.value })}
                  required
                  disabled={formDisabled}
                  className={`w-full px-3 py-2 border rounded-lg ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${reviewErrorFields?.channel_name ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                />
              </div>
            )}
            {CHANNELS_SHOW_ORDER_NO.includes(formData.channel_code) && (
              <div>
                <label className="block text-sm font-medium mb-1">เลขคำสั่งซื้อ</label>
                <input
                  type="text"
                  value={formData.channel_order_no}
                  onChange={(e) => { if (!marketplaceOrderNumberLocked) setFormData({ ...formData, channel_order_no: e.target.value }) }}
                  onBlur={() => {
                    const channelCode = (formData.channel_code || '').trim()
                    if (!CHANNELS_SHOW_ORDER_NO.includes(channelCode)) return
                    const orderNo = (formData.channel_order_no || '').trim()
                    if (!orderNo) return
                    const expected = channelOrderNoPrefixMap[channelCode] || []
                    if (expected.length === 0) return
                    if (!expected.some((p) => orderNo.startsWith(p))) {
                      setMessageModal({
                        open: true,
                        title: 'แจ้งเตือน',
                        message: `เลขคำสั่งซื้อไม่ตรงตามช่องทาง (ต้องขึ้นต้นด้วย: ${expected.join(', ')})`,
                      })
                    }
                  }}
                  disabled={marketplaceOrderNumberLocked || (formDisabled && !limitedReferenceFieldsEnabled)}
                  className={`w-full px-3 py-2 border rounded-lg ${(marketplaceOrderNumberLocked || (formDisabled && !limitedReferenceFieldsEnabled)) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${reviewErrorFields?.channel_order_no ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                />
              </div>
            )}
            {isCurrentBillSelfPickup() && (
              <div>
                <label className="block text-sm font-medium mb-1">วันที่ เวลา นัดรับ <span className="text-red-500">*</span></label>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (formDisabled) return
                    scheduledPickupInputRef.current?.showPicker?.()
                    scheduledPickupInputRef.current?.focus()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      if (formDisabled) return
                      scheduledPickupInputRef.current?.showPicker?.()
                      scheduledPickupInputRef.current?.focus()
                    }
                  }}
                  className={`w-full px-3 py-2 border rounded-lg cursor-pointer ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : 'bg-white'}`}
                >
                  <input
                    ref={scheduledPickupInputRef}
                    type="datetime-local"
                    value={formData.scheduled_pickup_at ?? ''}
                    onChange={(e) => {
                      const v = e.target.value
                      setFormData((prev) => ({ ...prev, scheduled_pickup_at: v }))
                    }}
                    step={60}
                    required
                    disabled={formDisabled}
                    className="w-full bg-transparent border-none outline-none cursor-pointer min-h-[1.5rem] [color-scheme:light]"
                  />
                </div>
                {formData.scheduled_pickup_at && (() => {
                  const d = new Date(formData.scheduled_pickup_at)
                  if (isNaN(d.getTime())) return null
                  const day = String(d.getDate()).padStart(2, '0')
                  const month = String(d.getMonth() + 1).padStart(2, '0')
                  const year = d.getFullYear() + 543
                  const h = String(d.getHours()).padStart(2, '0')
                  const m = String(d.getMinutes()).padStart(2, '0')
                  return (
                    <p className="mt-1 text-sm text-gray-600">
                      เลือกแล้ว: {day}/{month}/{year} {h}:{m} น.
                    </p>
                  )
                })()}
              </div>
            )}
            {!isCurrentBillSelfPickup() && (
              <div>
                <label className="block text-sm font-medium mb-1">เลขพัสดุ</label>
                <input
                  type="text"
                  value={formData.tracking_number}
                  onChange={(e) => setFormData({ ...formData, tracking_number: e.target.value })}
                  placeholder="กรอกเลขพัสดุ"
                  disabled={(marketplaceCorrectionMode && !reviewErrorFields?.tracking_number) || !limitedReferenceFieldsEnabled && (!CHANNELS_ENABLE_TRACKING.includes(formData.channel_code) || formDisabled)}
                  className={`w-full px-3 py-2 border rounded-lg ${((marketplaceCorrectionMode && !reviewErrorFields?.tracking_number) || !limitedReferenceFieldsEnabled && (!CHANNELS_ENABLE_TRACKING.includes(formData.channel_code) || formDisabled)) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${reviewErrorFields?.tracking_number ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                />
              </div>
            )}
            {showExpressReceiptField && (
              <div>
                <label className="block text-sm font-medium mb-1">เลขรับพัสดุด่วน</label>
                <input
                  type="text"
                  value={formData.express_receipt_number}
                  onChange={(e) => setFormData({ ...formData, express_receipt_number: e.target.value })}
                  disabled={(marketplaceCorrectionMode && !reviewErrorFields?.express_receipt_number) || formDisabled && !limitedReferenceFieldsEnabled}
                  className={`w-full rounded-lg border border-cyan-300 px-3 py-2 font-mono ${((marketplaceCorrectionMode && !reviewErrorFields?.express_receipt_number) || formDisabled && !limitedReferenceFieldsEnabled) ? 'cursor-not-allowed bg-gray-100 text-gray-500' : 'bg-cyan-50/40'} ${reviewErrorFields?.express_receipt_number ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                />
              </div>
            )}
          </div>
        </div>
        )}
      </div>

      {/* ขยายเต็มความกว้างของพื้นที่เนื้อหา (ไม่กระทบเมนูซ้าย) */}
      <div className="-mx-4 sm:-mx-6 lg:-mx-8 bg-white px-4 sm:px-6 lg:px-8 py-6 rounded-lg shadow" style={{ position: 'relative', overflow: 'hidden' }}>
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <h3 className="text-xl font-bold mr-auto flex items-center gap-2 flex-wrap">
            รายการสินค้า
            {requiresConfirmDesign && (
              <span className="text-xs sm:text-sm font-semibold px-2 py-0.5 rounded-full bg-fuchsia-100 text-fuchsia-800 ring-1 ring-fuchsia-200">
                ออกแบบ
              </span>
            )}
          </h3>
          <button
            type="button"
            onClick={() => {
              if (formDisabled) return
              setRequiresConfirmDesign((v) => !v)
            }}
            disabled={formDisabled}
            title={
              requiresConfirmDesign
                ? 'คลิกเพื่อยกเลิกเครื่องหมายออกแบบ'
                : 'ทำเครื่องหมายออกแบบสำหรับบิลนี้'
            }
            className={`px-3 py-2 rounded-lg text-sm font-medium shrink-0 border transition-colors ${
              formDisabled
                ? 'bg-gray-100 text-gray-500 border-gray-200 cursor-not-allowed'
                : requiresConfirmDesign
                  ? 'bg-fuchsia-800 text-white border-fuchsia-800 shadow-sm hover:bg-fuchsia-900'
                  : 'bg-white text-fuchsia-700 border-fuchsia-300 hover:bg-fuchsia-50'
            }`}
          >
            ออกแบบ
          </button>
          <button
            type="button"
            onClick={downloadStandardOrderTemplate}
            disabled={formDisabled}
            className={`px-3 py-2 rounded-lg text-sm font-medium ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : 'bg-teal-600 text-white hover:bg-teal-700'}`}
          >
            Template (Standard)
          </button>
          <button
            type="button"
            onClick={downloadPgtrTemplate}
            disabled={formDisabled}
            className={`px-3 py-2 rounded-lg text-sm font-medium ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : 'bg-teal-600 text-white hover:bg-teal-700'}`}
          >
            Template (PGTR)
          </button>
          <button
            type="button"
            onClick={() => {
              if (formDisabled) return
              setImportMode('standard-pgtr')
              setImportFile(null)
              setImportSummary(null)
              setWyFile(null)
              setWyStatus('')
              setImportModalOpen(true)
            }}
            disabled={formDisabled}
            className={`px-3 py-2 rounded-lg text-sm font-medium ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : 'bg-green-600 text-white hover:bg-green-700'}`}
          >
            Import Orders from File
          </button>
          <button
            type="button"
            onClick={() => {
              if (formDisabled) return
              setImportMode('wy')
              setImportFile(null)
              setImportSummary(null)
              setWyFile(null)
              setWyStatus('')
              setImportModalOpen(true)
            }}
            disabled={formDisabled}
            className={`px-3 py-2 rounded-lg text-sm font-medium ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : 'bg-pink-500 text-white hover:bg-pink-600'}`}
          >
            Import Order (WY)
          </button>
        </div>
        {order?.source_marketplace_order_id && (
          <p className="mb-3 text-xs text-slate-500">สินค้าอ้างอิงจาก SKU และแก้ไขในหน้านี้ไม่ได้ หากสินค้าไม่ถูกต้อง กรุณาแจ้งแก้ไข SKU ต้นทาง</p>
        )}
        <div className="overflow-x-auto" style={{ overflowY: 'hidden' }}>
          <table className="w-full border-collapse text-sm" style={{ position: 'relative' }}>
            <thead>
              <tr className="bg-gray-100">
                <th className="border p-1 text-center w-10 text-[10px] leading-tight whitespace-nowrap">ฟรี</th>
                <th className="border p-1 text-center w-10 text-[10px] leading-tight whitespace-nowrap">#</th>
                <th className="border p-1.5 ">ชื่อสินค้า</th>
                <th className="border p-1 text-center w-14 text-[10px] leading-tight whitespace-nowrap">OH</th>
                <th className="border p-1.5 w-32">สีหมึก</th>
                <th className="border p-1.5 w-16">ชั้น</th>
                <th className="border p-1.5 w-28 min-w-[7rem]">ลาย</th>
                {/* คอลัมน์เส้นซ่อนไว้ — เปิดใช้งานได้ในอนาคต */}
                {/* <th className="border p-1.5 w-16">เส้น</th> */}
                <th className="border p-1.5 w-[6.25rem] min-w-[6.25rem]">ฟอนต์</th>
                <th className="border p-1 text-center w-14 text-[10px] leading-tight whitespace-nowrap">ไม่รับชื่อ</th>
                <th className="border p-1.5">บรรทัด 1</th>
                <th className="border p-1.5">บรรทัด 2</th>
                <th className="border p-1.5">บรรทัด 3</th>
                <th className="border p-1.5 w-14">จำนวน</th>
                <th className="border p-1 w-20 text-[10px] leading-tight whitespace-nowrap">ราคา/หน่วย</th>
                <th className="border p-1.5 w-28">หมายเหตุ</th>
                <th className="border p-1.5 w-20">ไฟล์แนบ</th>
                <th className="border p-1.5 w-10"></th>
              </tr>
            </thead>
            <tbody>
              {items.map((item, index) => {
                const canPickCover = coverProduct && String(coverProduct.id) === String(item.product_id) &&
                  !formDisabled && isFieldEnabled(index, 'notes')
                const productCategory = getProductCategoryForItem(item)
                const isSystemAutoGift = isSystemAutoGiftItem(item)
                const patternInputValue =
                  patternSearchTerm[index] !== undefined ? patternSearchTerm[index] : (item.cartoon_pattern || '')
                const lineLimit = getLineCountForPattern(item.cartoon_pattern)
                const patternForLimits = getPatternByName(item.cartoon_pattern ?? '')
                const stock = getStockSnapshot(item.product_id || null)
                // OH: แสดงยอดขายได้ (on_hand − reserved) ให้ตรงกับ validateItemsAgainstStock
                const sellableQty = Number(stock.available_to_sell || 0)
                const isOutOfStock = Boolean(item.product_id) && sellableQty <= 0
                return (
                <tr key={index} className={`${itemGroupRowClass(index)} ${(item as { is_free?: boolean }).is_free ? 'bg-green-50' : ''}`}>
                  <td className="border p-1 align-middle">
                    <div className="flex items-center justify-center min-h-[28px]">
                      <input
                        type="checkbox"
                        checked={!!(item as { is_free?: boolean }).is_free}
                        onChange={(e) => updateItem(index, 'is_free', e.target.checked)}
                        disabled={formDisabled || isSystemAutoGift}
                        title={isSystemAutoGift ? 'ของแถมอัตโนมัติจากระบบ' : 'สินค้าของแถม (ฟรี)'}
                        className="w-4 h-4 rounded border-gray-300 accent-green-500"
                      />
                    </div>
                  </td>
                  <td className="border p-1 text-center align-middle">
                    <span className="inline-flex items-center justify-center min-h-[28px] text-xs font-semibold text-gray-600">
                      {itemDisplayNumber(index)}
                    </span>
                  </td>
                  <td className="border p-1.5">
                    <div className="relative">
                      <FloatingLookupInput
                        type="text"
                        options={products.filter(isProductCategoryActiveForOrder).map(product => ({ key: String(product.id), value: product.product_name, secondary: product.product_code })).sort((a, b) => NATURAL_LOOKUP_COLLATOR.compare(a.value, b.value))}
                        showAllQueries={[...inkTypes.map(ink => ink.ink_name), ...fonts.map(font => font.font_name)]}
                        minDropdownWidth={520}
                        value={productSearchTerm[index] !== undefined ? productSearchTerm[index] : (item.product_name || '')}
                        disabled={formDisabled || !!order?.source_marketplace_order_id || isCondoSubRow(item) || isSystemAutoGift}
                        title={order?.source_marketplace_order_id ? 'สินค้าอ้างอิงจาก SKU หากไม่ถูกต้อง กรุณาแจ้งแก้ไข SKU ต้นทาง' : isSystemAutoGift ? 'รายการนี้เพิ่มอัตโนมัติจากระบบ' : undefined}
                        onChange={(e) => {
                          if (order?.source_marketplace_order_id) return
                          const searchTerm = e.target.value
                          setProductSearchTerm({ ...productSearchTerm, [index]: searchTerm })
                          
                          // ค้นหาสินค้าที่ตรงกับค่าที่พิมพ์ (ชื่อสินค้าหรือรหัสสินค้า)
                          const matchedProduct = findMatchedProduct(searchTerm)
                          
                          if (matchedProduct) {
                            const autoPrice = isManualPriceChannel ? (item.unit_price || 0) : getAutoProductPrice(String(matchedProduct.id), formData.channel_code)
                            if (isCondoProduct(matchedProduct.product_name)) {
                              ensureCondoRows(index, matchedProduct)
                              if (!isManualPriceChannel) updateItem(index, 'unit_price', autoPrice)
                            } else {
                              const nextItems = withoutDetailRowsForParent(items, index)
                              nextItems[index] = { ...nextItems[index],
                                product_id: matchedProduct.id,
                                product_name: matchedProduct.product_name,
                                unit_price: autoPrice,
                                is_detail_row: false,
                                parent_item_id: null,
                              }
                              setItems(nextItems)
                              rebuildSearchTerms(nextItems)
                            }
                          } else if (isCondoProduct(item.product_name) && item.product_type === 'ชั้น1' && searchTerm !== item.product_name) {
                            const nextItems = withoutDetailRowsForParent(items, index)
                            nextItems[index] = { ...nextItems[index], product_id: undefined, product_name: undefined, is_detail_row: false, parent_item_id: null }
                            setItems(nextItems)
                            rebuildSearchTerms(nextItems)
                            setProductSearchTerm(prev => ({ ...prev, [index]: searchTerm }))
                          } else if (searchTerm === '') {
                            // ถ้าล้างค่า ให้ล้าง product_id ด้วย
                            updateItem(index, 'product_id', undefined)
                            updateItem(index, 'product_name', undefined)
                          }
                        }}
                        onBlur={(e) => {
                          if (order?.source_marketplace_order_id) return
                          const inputValue = e.target.value.trim()
                          
                          if (!inputValue) {
                            // ถ้าไม่มีค่าและไม่มี product_id ให้ล้าง
                            if (!item.product_id) {
                              setProductSearchTerm({ ...productSearchTerm, [index]: '' })
                            }
                            return
                          }
                          
                          // ค้นหาสินค้าที่ตรงกับค่าที่พิมพ์ (ชื่อสินค้าหรือรหัสสินค้า)
                          const matchedProduct = findMatchedProduct(inputValue)
                          
                          if (matchedProduct) {
                            // อัพเดตให้ตรงกับสินค้าที่เลือก
                            const autoPrice = isManualPriceChannel ? (item.unit_price || 0) : getAutoProductPrice(String(matchedProduct.id), formData.channel_code)
                            if (isCondoProduct(matchedProduct.product_name)) {
                              ensureCondoRows(index, matchedProduct)
                              if (!isManualPriceChannel) updateItem(index, 'unit_price', autoPrice)
                            } else {
                              updateItemFields(index, {
                                product_id: matchedProduct.id,
                                product_name: matchedProduct.product_name,
                                unit_price: autoPrice,
                              })
                              setProductSearchTerm({ ...productSearchTerm, [index]: matchedProduct.product_name })
                            }
                          } else if (item.product_id) {
                            // ถ้าไม่ตรงกับสินค้าใดๆ แต่มี product_id อยู่แล้ว ให้ใช้ชื่อสินค้าที่เลือกไว้
                            setProductSearchTerm({ ...productSearchTerm, [index]: item.product_name || '' })
                          } else {
                            // ถ้าไม่ตรงและไม่มี product_id ให้ล้าง
                            setProductSearchTerm({ ...productSearchTerm, [index]: '' })
                          }
                        }}
                        placeholder="ค้นหาหรือเลือกสินค้า..."
                        className={`w-full px-1.5 py-1 border rounded min-w-[160px] max-w-full ${(formDisabled || !!order?.source_marketplace_order_id || isCondoSubRow(item)) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['product_name'] ?? reviewErrorFields?.product_name) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                        autoComplete="off"
                      />
                    </div>
                  </td>
                  <td className="border p-1 text-center align-middle">
                    {!item.product_id ? (
                      <span className="text-xs text-gray-400">-</span>
                    ) : (
                      <span className={`text-xs font-semibold ${isOutOfStock ? 'text-red-600' : 'text-emerald-700'}`}>
                        {sellableQty.toLocaleString()}
                      </span>
                    )}
                  </td>
                  <td className="border p-1.5">
                    <select
                      value={item.ink_color || ''}
                      onChange={(e) => {
                        const selectedInk = e.target.value
                        if (marketplaceCorrectionMode &&
                          PLASTIC_INK_BONUS_MAP[item.ink_color || '']?.product_name !== PLASTIC_INK_BONUS_MAP[selectedInk]?.product_name) {
                          setMessageModal({ open: true, title: 'ไม่สามารถเปลี่ยนรายการของแถม', message: 'หมึกที่เลือกต้องเปลี่ยนรายการสินค้าของแถม แต่บิล Marketplace ที่ลงข้อมูลผิดไม่อนุญาตให้เพิ่ม ลบ หรือเปลี่ยนสินค้า กรุณาประสานผู้ตรวจ' })
                          return
                        }
                        updateItem(index, 'ink_color', selectedInk)
                        if (marketplaceCorrectionMode) return

                        // โหมดแก้ไขแบบจำกัดเปลี่ยนเฉพาะข้อมูลผลิต ห้ามเพิ่ม/ลบแถวสินค้าแถม
                        if (nameLinesOnlyMode) return

                        // รวมชื่อสินค้าหมึกแฟลชพลาสติกทั้งหมด (ใช้หาแถวแถมที่มีอยู่แล้ว)
                        const allBonusNames = new Set(Object.values(PLASTIC_INK_BONUS_MAP).map(b => b.product_name))

                        // หาแถวแถมหมึกพลาสติกที่มีอยู่แล้วหลังแถวนี้ (แถวถัดไปที่เป็น is_free + ชื่อสินค้าตรง)
                        const findExistingBonusIndex = (fromIndex: number): number => {
                          const next = items[fromIndex + 1]
                          if (!next || !(next as { is_free?: boolean }).is_free) return -1
                          const nextProduct = products.find(p => p.id === next.product_id)
                          if (nextProduct && allBonusNames.has(nextProduct.product_name)) return fromIndex + 1
                          return -1
                        }

                        const existingBonusIdx = findExistingBonusIndex(index)
                        const bonusInfo = PLASTIC_INK_BONUS_MAP[selectedInk]

                        if (bonusInfo) {
                          // เลือกหมึกพลาสติก → ต้องมีแถวแถม
                          const matchedProduct = products.find(p => p.product_name === bonusInfo.product_name)
                          if (matchedProduct) {
                            if (existingBonusIdx >= 0) {
                              // มีแถวแถมอยู่แล้ว → เปลี่ยนเป็นหมึกสีใหม่
                              setItems(prev => {
                                const newItems = [...prev]
                                newItems[existingBonusIdx] = {
                                  ...newItems[existingBonusIdx],
                                  product_id: matchedProduct.id,
                                  product_name: matchedProduct.product_name,
                                  is_free: true,
                                  unit_price: 0,
                                }
                                return newItems
                              })
                              setProductSearchTerm(prev => ({ ...prev, [existingBonusIdx]: matchedProduct.product_name }))
                            } else {
                              // ยังไม่มีแถวแถม → เพิ่มใหม่
                              setItems(prev => {
                                const newItems = [...prev]
                                const bonusItem: Partial<OrderItem> = {
                                  product_id: matchedProduct.id,
                                  product_name: matchedProduct.product_name,
                                  product_type: 'ชั้น1',
                                  quantity: 1,
                                  unit_price: 0,
                                  is_free: true,
                                }
                                newItems.splice(index + 1, 0, bonusItem as any)
                                return newItems
                              })
                              setProductSearchTerm(prev => ({ ...prev, [index + 1]: matchedProduct.product_name }))
                            }
                          }
                        } else {
                          // ไม่ได้เลือกหมึกพลาสติก → ลบแถวแถมถ้ามี
                          if (existingBonusIdx >= 0) {
                            setItems(prev => prev.filter((_, i) => i !== existingBonusIdx))
                          }
                        }
                      }}
                      disabled={itemCorrectionLocked(index, 'ink_color') || (formDisabled && !limitedProductionFieldsEnabled) || !isFieldEnabled(index, 'ink_color')}
                      className={`w-full px-1.5 py-1 border rounded text-xs ${(itemCorrectionLocked(index, 'ink_color') || (formDisabled && !limitedProductionFieldsEnabled) || !isFieldEnabled(index, 'ink_color')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['ink_color'] ?? reviewErrorFields?.ink_color) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                    >
                      <option value="">เลือกสี</option>
                      {inkTypes.map((ink) => (
                        <option key={ink.id} value={ink.ink_name}>
                          {ink.ink_name}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="border p-1.5">
                    {limitedProductionFieldsEnabled && isCondoItem(item) ? (
                      <select
                        value={item.product_type || 'ชั้น1'}
                        onChange={(e) => updateItem(index, 'product_type', e.target.value)}
                        disabled={itemCorrectionLocked(index, 'product_type')}
                        className={`w-full px-1 py-1 border rounded text-xs ${itemCorrectionLocked(index, 'product_type') ? 'bg-gray-100 text-gray-500' : 'bg-white'} ${marketplaceCorrectionMode && !itemCorrectionLocked(index, 'product_type') ? 'ring-2 ring-red-500' : ''}`}
                        title="แก้ไขชั้นได้เฉพาะตรายางคอนโด"
                      >
                        {getCondoLayerOptions(item).map((layer) => (
                          <option key={layer} value={layer}>{layer}</option>
                        ))}
                      </select>
                    ) : (
                      <div className="w-full px-1.5 py-1 border rounded text-xs bg-gray-100 text-gray-500 text-center">
                        {item.product_type || 'ชั้น1'}
                      </div>
                    )}
                  </td>
                  <td className="border p-1.5 w-28 min-w-[7rem]">
                    <div className="relative">
                      <FloatingLookupInput
                        type="text"
                        options={getFilteredPatterns(productCategory, '').map(pattern => ({ key: String(pattern.id), value: pattern.pattern_name }))}
                        value={patternInputValue}
                        onChange={(e) => {
                          const nextValue = e.target.value
                          setPatternSearchTerm({ ...patternSearchTerm, [index]: nextValue })
                          if (nextValue.trim() === '') {
                            updateItem(index, 'cartoon_pattern', '')
                            return
                          }
                          // อนุญาตให้กรอก "0" เป็นค่าพิเศษ (ไม่ต้องการลาย)
                          if (nextValue.trim() === '0') {
                            updateItem(index, 'cartoon_pattern', '0')
                            return
                          }
                          const matchedPattern = getPatternByName(nextValue)
                          if (matchedPattern) {
                            updateItem(index, 'cartoon_pattern', matchedPattern.pattern_name)
                            setPatternSearchTerm({ ...patternSearchTerm, [index]: matchedPattern.pattern_name })
                            applyLineCountToItem(index, matchedPattern.line_count ?? null)
                          }
                        }}
                        onBlur={(e) => {
                          const inputValue = e.target.value.trim()
                          if (!inputValue) {
                            if (!item.cartoon_pattern) {
                              setPatternSearchTerm({ ...patternSearchTerm, [index]: '' })
                            }
                            return
                          }
                          // อนุญาตให้กรอก "0" เป็นค่าพิเศษ (ไม่ต้องการลาย)
                          if (inputValue === '0') {
                            updateItem(index, 'cartoon_pattern', '0')
                            setPatternSearchTerm({ ...patternSearchTerm, [index]: '0' })
                            return
                          }
                          const matchedPattern = getPatternByName(inputValue)
                          if (matchedPattern) {
                            updateItem(index, 'cartoon_pattern', matchedPattern.pattern_name)
                            setPatternSearchTerm({ ...patternSearchTerm, [index]: matchedPattern.pattern_name })
                            applyLineCountToItem(index, matchedPattern.line_count ?? null)
                          } else if (item.cartoon_pattern) {
                            setPatternSearchTerm({ ...patternSearchTerm, [index]: item.cartoon_pattern || '' })
                          } else {
                            setPatternSearchTerm({ ...patternSearchTerm, [index]: '' })
                          }
                        }}
                        disabled={itemCorrectionLocked(index, 'cartoon_pattern') || (formDisabled && !limitedProductionFieldsEnabled) || !isFieldEnabled(index, 'cartoon_pattern')}
                        className={`w-full px-1.5 py-1 border rounded text-xs min-w-0 max-w-[12rem] ${(itemCorrectionLocked(index, 'cartoon_pattern') || (formDisabled && !limitedProductionFieldsEnabled) || !isFieldEnabled(index, 'cartoon_pattern')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['cartoon_pattern'] ?? reviewErrorFields?.cartoon_pattern) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                        placeholder="ลาย"
                        autoComplete="off"
                      />
                    </div>
                  </td>
                  {/* คอลัมน์เส้นซ่อนไว้ — เปิดใช้งานได้ในอนาคต */}
                  {/* <td className="border p-1.5">
                    <input
                      type="text"
                      value={item.line_pattern || ''}
                      onChange={(e) => updateItem(index, 'line_pattern', e.target.value)}
                      disabled={(formDisabled && !(marketplaceCorrectionMode && !itemCorrectionLocked(index, 'line_pattern'))) || !isFieldEnabled(index, 'line_pattern')}
                      className={`w-full px-1.5 py-1 border rounded text-xs min-w-0 max-w-[4rem] ${((formDisabled && !(marketplaceCorrectionMode && !itemCorrectionLocked(index, 'line_pattern'))) || !isFieldEnabled(index, 'line_pattern')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['line_art'] ?? reviewErrorFields?.line_art) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                      placeholder="เส้น"
                    />
                  </td> */}
                  <td className="border p-1.5 w-[6.25rem] min-w-[6.25rem]">
                    <div className="relative">
                      <FloatingLookupInput
                        type="text"
                        options={fonts.map(font => ({ key: font.font_code, value: font.font_name }))}
                        value={fontSearchTerm[index] !== undefined ? fontSearchTerm[index] : (item.font || '')}
                        onChange={(e) => {
                          const nextValue = e.target.value
                          setFontSearchTerm({ ...fontSearchTerm, [index]: nextValue })
                          if (nextValue.trim() === '') {
                            updateItem(index, 'font', '')
                            return
                          }
                          // อนุญาตให้กรอก "0" เป็นค่าพิเศษ (ไม่ต้องการฟอนต์)
                          if (nextValue.trim() === '0') {
                            updateItem(index, 'font', '0')
                            return
                          }
                          const matchedFont = fonts.find(f => f.font_name.trim().toLowerCase() === nextValue.trim().toLowerCase())
                          if (matchedFont) {
                            updateItem(index, 'font', matchedFont.font_name)
                            setFontSearchTerm({ ...fontSearchTerm, [index]: matchedFont.font_name })
                          }
                        }}
                        onBlur={(e) => {
                          const inputValue = e.target.value.trim()
                          if (!inputValue) {
                            if (!item.font) {
                              setFontSearchTerm({ ...fontSearchTerm, [index]: '' })
                            }
                            return
                          }
                          // อนุญาตให้กรอก "0" เป็นค่าพิเศษ (ไม่ต้องการฟอนต์)
                          if (inputValue === '0') {
                            updateItem(index, 'font', '0')
                            setFontSearchTerm({ ...fontSearchTerm, [index]: '0' })
                            return
                          }
                          const matchedFont = fonts.find(f => f.font_name.trim().toLowerCase() === inputValue.toLowerCase())
                          if (matchedFont) {
                            updateItem(index, 'font', matchedFont.font_name)
                            setFontSearchTerm({ ...fontSearchTerm, [index]: matchedFont.font_name })
                          } else if (item.font) {
                            setFontSearchTerm({ ...fontSearchTerm, [index]: item.font || '' })
                          } else {
                            setFontSearchTerm({ ...fontSearchTerm, [index]: '' })
                          }
                        }}
                        disabled={itemCorrectionLocked(index, 'font') || (formDisabled && !limitedProductionFieldsEnabled) || !isFieldEnabled(index, 'font')}
                        className={`w-full min-w-0 max-w-[12rem] px-1.5 py-1 border rounded text-xs ${(itemCorrectionLocked(index, 'font') || (formDisabled && !limitedProductionFieldsEnabled) || !isFieldEnabled(index, 'font')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['font'] ?? reviewErrorFields?.font) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                        placeholder="ฟอนต์"
                        autoComplete="off"
                      />
                    </div>
                  </td>
                  <td className="border p-1.5 align-middle">
                    <div className="flex items-center justify-center min-h-[28px]">
                      <input
                        type="checkbox"
                        checked={!!(item as { no_name_line?: boolean }).no_name_line}
                        onChange={(e) => updateItem(index, 'no_name_line', e.target.checked)}
                        disabled={marketplaceCorrectionMode || (formDisabled && !limitedProductionFieldsEnabled) || (!!order?.source_marketplace_order_id && !isFieldEnabled(index, 'line_1'))}
                        title="ติ๊ก = ไม่รับข้อความบรรทัด 1–3"
                        className={`w-4 h-4 rounded border-gray-300 ${order?.source_marketplace_order_id && (reviewErrorFieldsByItem?.[index]?.no_name_line ?? reviewErrorFields?.no_name_line) ? 'ring-2 ring-red-500' : ''}`}
                      />
                    </div>
                  </td>
                  <td className="border p-1.5">
                    {(() => {
                      const line1Disabled =
                        readOnly ||
                        viewOnly ||
                        itemCorrectionLocked(index, 'line_1') || !isFieldEnabled(index, 'line_1') ||
                        !!(item as { no_name_line?: boolean }).no_name_line ||
                        (lineLimit != null && lineLimit < 1)
                      const line1Max = getEffectiveLineCharLimit(patternForLimits, 1)
                      const line1Len = countThaiBillChars(item.line_1 || '')
                      const line1Warn = !line1Disabled && line1Max != null && line1Len > line1Max
                      return (
                        <div className="flex items-center gap-0.5 min-w-0">
                          <input
                            type="text"
                            value={item.line_1 || ''}
                            onChange={(e) => updateItem(index, 'line_1', e.target.value)}
                            onPaste={(e) => {
                              const text = e.clipboardData.getData('text')
                              if (checkDuplicateLinePaste(text, `${index}:line_1`)) {
                                e.preventDefault()
                                return
                              }
                              const handled = handleLine1Paste(index, text)
                              if (handled) e.preventDefault()
                            }}
                            disabled={line1Disabled}
                            className={`flex-1 min-w-0 px-1.5 py-1 border rounded text-xs ${line1Disabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['line_1'] ?? reviewErrorFields?.line_1) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                          />
                          {line1Warn ? (
                            <span
                              className="text-amber-600 font-bold text-sm shrink-0 cursor-help select-none leading-none"
                              title={`เกิน ${line1Len - line1Max!} ตัว`}
                            >
                              !
                            </span>
                          ) : null}
                        </div>
                      )
                    })()}
                  </td>
                  <td className="border p-1.5">
                    {(() => {
                      const line2Disabled =
                        readOnly ||
                        viewOnly ||
                        itemCorrectionLocked(index, 'line_2') || !isFieldEnabled(index, 'line_2') ||
                        !!(item as { no_name_line?: boolean }).no_name_line ||
                        (lineLimit != null && lineLimit < 2)
                      const line2Max = getEffectiveLineCharLimit(patternForLimits, 2)
                      const line2Len = countThaiBillChars(item.line_2 || '')
                      const line2Warn = !line2Disabled && line2Max != null && line2Len > line2Max
                      return (
                        <div className="flex items-center gap-0.5 min-w-0">
                          <input
                            type="text"
                            value={item.line_2 || ''}
                            onChange={(e) => updateItem(index, 'line_2', e.target.value)}
                            onPaste={(e) => {
                              if (checkDuplicateLinePaste(e.clipboardData.getData('text'), `${index}:line_2`)) e.preventDefault()
                            }}
                            disabled={line2Disabled}
                            className={`flex-1 min-w-0 px-1.5 py-1 border rounded text-xs ${
                              line2Disabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''
                            } ${(reviewErrorFieldsByItem?.[index]?.['line_2'] ?? reviewErrorFields?.line_2) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                          />
                          {line2Warn ? (
                            <span
                              className="text-amber-600 font-bold text-sm shrink-0 cursor-help select-none leading-none"
                              title={`เกิน ${line2Len - line2Max!} ตัว`}
                            >
                              !
                            </span>
                          ) : null}
                        </div>
                      )
                    })()}
                  </td>
                  <td className="border p-1.5">
                    {(() => {
                      const line3Disabled =
                        readOnly ||
                        viewOnly ||
                        itemCorrectionLocked(index, 'line_3') || !isFieldEnabled(index, 'line_3') ||
                        !!(item as { no_name_line?: boolean }).no_name_line ||
                        (lineLimit != null && lineLimit < 3)
                      const line3Max = getEffectiveLineCharLimit(patternForLimits, 3)
                      const line3Len = countThaiBillChars(item.line_3 || '')
                      const line3Warn = !line3Disabled && line3Max != null && line3Len > line3Max
                      return (
                        <div className="flex items-center gap-0.5 min-w-0">
                          <input
                            type="text"
                            value={item.line_3 || ''}
                            onChange={(e) => updateItem(index, 'line_3', e.target.value)}
                            onPaste={(e) => {
                              if (checkDuplicateLinePaste(e.clipboardData.getData('text'), `${index}:line_3`)) e.preventDefault()
                            }}
                            disabled={line3Disabled}
                            className={`flex-1 min-w-0 px-1.5 py-1 border rounded text-xs ${
                              line3Disabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''
                            } ${(reviewErrorFieldsByItem?.[index]?.['line_3'] ?? reviewErrorFields?.line_3) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                          />
                          {line3Warn ? (
                            <span
                              className="text-amber-600 font-bold text-sm shrink-0 cursor-help select-none leading-none"
                              title={`เกิน ${line3Len - line3Max!} ตัว`}
                            >
                              !
                            </span>
                          ) : null}
                        </div>
                      )
                    })()}
                  </td>
                  <td className="border p-1.5">
                    <input
                      type="number"
                      value={isCondoSubRow(item) ? '' : (item.quantity === 0 ? '' : (item.quantity || 1))}
                      placeholder={isCondoSubRow(item) ? '-' : undefined}
                      onChange={(e) => {
                        const v = e.target.value
                        updateItem(index, 'quantity', v === '' ? 0 : (parseInt(v) || 0))
                      }}
                      onBlur={() => {
                        if (!isCondoSubRow(item) && !item.quantity) updateItem(index, 'quantity', 1)
                      }}
                      onWheel={(e) => (e.target as HTMLInputElement).blur()}
                      min="1"
                      disabled={marketplaceQuantityLocked || formDisabled || isCondoSubRow(item) || isSystemAutoGift || !isFieldEnabled(index, 'quantity')}
                      title={isSystemAutoGift ? 'จำนวนของแถมควบคุมอัตโนมัติโดยระบบ' : (isCondoSubRow(item) ? 'แถวรายละเอียดชั้น ไม่นับจำนวนสินค้าเพิ่ม' : undefined)}
                      className={`w-full px-1.5 py-1 border rounded text-xs min-w-0 ${(marketplaceQuantityLocked || formDisabled || !isFieldEnabled(index, 'quantity')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${(reviewErrorFieldsByItem?.[index]?.['quantity'] ?? reviewErrorFields?.quantity) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                    />
                  </td>
                  <td className="border p-1.5">
                    {/* ราคา/หน่วย — ล็อกถาวร ราคามาจากระบบ (product master / ข้อมูลชำระเงิน) เท่านั้น */}
                    <input
                      type="number"
                      value={isCondoSubRow(item) ? '' : (item.unit_price ?? '')}
                      placeholder={isCondoSubRow(item) ? '-' : '0.00'}
                      disabled
                      title="ราคา/หน่วยกำหนดโดยระบบ แก้ไขเองไม่ได้"
                      className={`w-full px-1.5 py-1 border rounded text-xs min-w-0 bg-gray-100 text-gray-500 cursor-not-allowed ${(reviewErrorFieldsByItem?.[index]?.['unit_price'] ?? (!isManualPriceChannel && reviewErrorFields?.unit_price)) ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                    />
                  </td>
                  <td className="border p-1.5">
                    {(() => {
                      const noName = !!(item as { no_name_line?: boolean }).no_name_line
                      const displayValue = noName ? ('ไม่รับชื่อ' + (item.notes ? ' ' + item.notes : '')) : (item.notes || '')
                      const isExpanded = notesFocusedIndex === index
                      return isExpanded ? (
                        <textarea
                          value={displayValue}
                          onChange={(e) => {
                            const v = e.target.value
                            if (noName) {
                              const rest = v.startsWith('ไม่รับชื่อ') ? v.replace(/^ไม่รับชื่อ\s*/, '') : v
                              updateItem(index, 'notes', rest)
                            } else {
                              updateItem(index, 'notes', v)
                            }
                          }}
                          onBlur={() => setNotesFocusedIndex(null)}
                          disabled={formDisabled || !isFieldEnabled(index, 'notes')}
                          placeholder={noName ? 'ไม่รับชื่อ (พิมพ์หมายเหตุเพิ่มได้)' : 'หมายเหตุเพิ่มเติม'}
                          rows={4}
                          className={`w-full min-w-[120px] px-1.5 py-1 border rounded resize-y text-xs ${(formDisabled || !isFieldEnabled(index, 'notes')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''}`}
                          autoFocus
                        />
                      ) : (
                        <input
                          type="text"
                          value={displayValue}
                          onChange={(e) => {
                            const v = e.target.value
                            if (noName) {
                              const rest = v.startsWith('ไม่รับชื่อ') ? v.replace(/^ไม่รับชื่อ\s*/, '') : v
                              updateItem(index, 'notes', rest)
                            } else {
                              updateItem(index, 'notes', v)
                            }
                          }}
                          onFocus={() => setNotesFocusedIndex(index)}
                          disabled={formDisabled || !isFieldEnabled(index, 'notes')}
                          placeholder={noName ? 'ไม่รับชื่อ' : 'หมายเหตุเพิ่มเติม'}
                          className={`w-full px-1.5 py-1 border rounded text-xs min-w-0 ${(formDisabled || !isFieldEnabled(index, 'notes')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''}`}
                        />
                      )
                    })()}
                    {canPickCover && (
                      <CoverPatternPicker
                        notes={item.notes || ''}
                        onSelect={(code) => updateItem(index, 'notes', writeCoverPattern(item.notes || '', code))}
                      />
                    )}
                  </td>
                  <td className="border p-1.5">
                    {(() => {
                      const isFileExpanded = fileAttachmentFocusedIndex === index
                      const attachValue = (item.file_attachment || '').trim()
                      const isInvalidUrl = attachValue !== '' && !/^https?:\/\/.+/i.test(attachValue)
                      return (
                        <div className="space-y-1.5">
                          <input
                            type="text"
                            value={item.attachment_name || ''}
                            onChange={(e) => updateItem(index, 'attachment_name', e.target.value)}
                            disabled={formDisabled || !isFieldEnabled(index, 'attachment')}
                            placeholder="ชื่อกำกับ"
                            className={`w-full px-1.5 py-1 border rounded text-xs min-w-[120px] ${(formDisabled || !isFieldEnabled(index, 'attachment')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''}`}
                          />
                          {isFileExpanded ? (
                            <textarea
                              value={item.file_attachment || ''}
                              onChange={(e) => updateItem(index, 'file_attachment', e.target.value)}
                              onBlur={() => {
                                setFileAttachmentFocusedIndex(null)
                                const val = (item.file_attachment || '').trim()
                                if (val && !/^https?:\/\/.+/i.test(val)) {
                                  setMessageModal({
                                    open: true,
                                    title: 'แจ้งเตือน',
                                    message: `ไฟล์แนบรายการที่ ${index + 1} ไม่ใช่ลิงก์ (URL)\nกรุณาใส่ลิงก์ที่ขึ้นต้นด้วย http:// หรือ https://`,
                                  })
                                }
                              }}
                              disabled={formDisabled || !isFieldEnabled(index, 'attachment')}
                              placeholder="URL ไฟล์แนบ"
                              rows={3}
                              className={`w-full min-w-[80px] px-1.5 py-1 border rounded resize-y text-xs ${(formDisabled || !isFieldEnabled(index, 'attachment')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${isInvalidUrl ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                              autoFocus
                            />
                          ) : (
                            <input
                              type="text"
                              value={item.file_attachment || ''}
                              onChange={(e) => updateItem(index, 'file_attachment', e.target.value)}
                              onFocus={() => setFileAttachmentFocusedIndex(index)}
                              disabled={formDisabled || !isFieldEnabled(index, 'attachment')}
                              placeholder="ไฟล์แนบ"
                              className={`w-full px-1.5 py-1 border rounded text-xs min-w-0 ${(formDisabled || !isFieldEnabled(index, 'attachment')) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${isInvalidUrl ? 'ring-2 ring-red-500 border-red-500' : ''}`}
                            />
                          )}
                          {isInvalidUrl && (
                            <p className="text-[10px] text-red-500 mt-0.5 leading-tight">ไม่ใช่ลิงก์ (URL)</p>
                          )}
                        </div>
                      )
                    })()}
                  </td>
                  <td className="border p-1.5 align-middle">
                    {!formDisabled && !isSystemAutoGift && (
                    <button
                      type="button"
                      onClick={() => removeItem(index)}
                      className="flex h-8 w-8 items-center justify-center rounded bg-red-500 text-white hover:bg-red-600"
                      aria-label="ลบรายการสินค้า"
                      title="ลบ"
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true" className="block h-4 w-4" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
                        <path d="M6 6l12 12M18 6L6 18" />
                      </svg>
                    </button>
                    )}
                    {!formDisabled && isSystemAutoGift && (
                      <span className="text-[10px] font-medium text-green-700" title="จัดการอัตโนมัติโดยระบบ">
                        อัตโนมัติ
                      </span>
                    )}
                  </td>
                </tr>
              )
              })}
            </tbody>
          </table>
        </div>
        {!formDisabled && (
        <button
          type="button"
          onClick={addItem}
          className="mt-4 px-4 py-2 bg-gray-500 text-white rounded hover:bg-gray-600"
        >
          + เพิ่มแถว
        </button>
        )}
      </div>

      <div className="bg-white p-6 rounded-lg shadow">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* ฝั่งซ้าย: อัพโหลดสลิปโอนเงิน — แสดงเฉพาะเมื่อช่องทางอยู่ใน bank_settings_channels (ซ่อนสำหรับ OFFICE) */}
          <div>
            {(() => {
              if (CHANNELS_SKIP_CUSTOMER_FIELDS.includes(formData.channel_code)) {
                return <div className="text-gray-400 text-sm italic">ช่องทาง Office ไม่ต้องอัพโหลดสลิป</div>
              }
              const channelCode = formData.channel_code?.trim() || ''
              const channelRequiresSlip = formData.payment_method === 'โอน' && (channelCodesWithSlipVerification.has(channelCode) || CHANNELS_SHOW_SLIP_UPLOAD.includes(channelCode))
              if (discountCheck && maySkipSlip(discountCheck, Number(discountPreview().header.total_amount))) {
                return <div className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm font-semibold text-green-700">ไม่ต้องชำระเงิน — ส่วนลดอนุมัติแล้ว ไม่ต้องอัปโหลดหรือตรวจสลิป</div>
              }
              const hasExistingSlips = uploadedSlipPaths.length > 0
              if (channelRequiresSlip || hasExistingSlips) {
                return (
                  <>
                    <h4 className="font-semibold mb-3 text-lg">อัพโหลดสลิปโอนเงิน</h4>
                    <SlipUploadSimple
                      billNo={order?.bill_no || null}
                      orderId={order?.id || null}
                      existingSlips={uploadedSlipPaths}
                      readOnly={formData.payment_method !== 'โอน' || formDisabled}
                      onSlipsUploaded={(slipStoragePaths) => {
                        setUploadedSlipPaths(slipStoragePaths)
                      }}
                      onBindSlipPaths={async (orderId, paths) => {
                        try {
                          const { data: existing } = await supabase
                            .from('ac_verified_slips')
                            .select('slip_storage_path')
                            .eq('order_id', orderId)
                            .eq('is_deleted', false)
                          const existingSet = new Set((existing || []).map((r: { slip_storage_path?: string | null }) => r.slip_storage_path).filter(Boolean))
                          for (const path of paths) {
                            if (existingSet.has(path)) continue
                            await supabase.from('ac_verified_slips').insert({
                              order_id: orderId,
                              slip_image_url: path,
                              slip_storage_path: path,
                              verified_amount: 0,
                            })
                          }
                        } catch (e) {
                          console.error('Bind slip paths:', e)
                        }
                      }}
                    />
                  </>
                )
              }
              if (formData.payment_method === 'โอน' && channelCode) {
                return (
                  <div className="text-amber-700 text-sm bg-amber-50 border border-amber-200 rounded-lg p-3">
                    ช่องทางนี้ไม่อยู่ในตัวเลือกการตั้งค่าข้อมูลธนาคาร ไม่ต้องอัพโหลดสลิป
                  </div>
                )
              }
              return (
                <div className="text-gray-400 text-sm italic">
                  เลือกวิธีการชำระ &quot;โอน&quot; เพื่ออัพโหลดสลิป
                </div>
              )
            })()}
          </div>

          {/* ฝั่งขวา: ข้อมูลการชำระเงิน — ยาวถึงด้านล่างของแถวปุ่มฝั่งซ้าย */}
          <div className="flex min-w-0 flex-col gap-4 md:col-start-2 md:row-start-1 md:row-span-2">
            <h3 className="text-xl font-bold mb-2">ข้อมูลการชำระเงิน</h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="min-w-0">
              <label className="block text-sm font-medium mb-1">ราคารวม</label>
              <input
                type="text"
                inputMode="decimal"
                value={priceInput ?? (formData.price ? formData.price.toLocaleString('th-TH', { maximumFractionDigits: 2 }) : '')}
                onFocus={() => { if (isManualPriceChannel) setPriceInput(formData.price ? String(formData.price) : '') }}
                onBlur={() => setPriceInput(null)}
                onChange={(e) => {
                  const value = e.target.value.replace(/,/g, '')
                  if (!/^\d*(\.\d{0,2})?$/.test(value)) return
                  setPriceInput(value)
                  setFormData({ ...formData, price: parseFloat(value) || 0 })
                }}
                onWheel={(e) => (e.target as HTMLInputElement).blur()}
                readOnly={formDisabled || claimFinancialLocked || !isManualPriceChannel}
                step="0.01"
                className={`w-full px-3 py-2 border rounded-lg font-semibold ${
                  isManualPriceChannel ? '' : 'bg-gray-100 text-gray-500'
                } ${reviewErrorFields?.unit_price ? 'ring-2 ring-red-500 border-red-500' : ''}`}
              />
              <p className="text-xs text-gray-500 mt-1">
                {claimFinancialLocked ? 'ใช้ยอดเคลมที่อนุมัติแล้ว หากเปลี่ยนยอดให้แก้ผ่านคำขอเคลม' : isManualPriceChannel ? 'กรอกยอดเองสำหรับช่องทางที่รองรับ' : 'คำนวณจากรายการสินค้า'}
              </p>
              {!claimFinancialLocked && isManualPriceChannel && (!formData.price || formData.price <= 0) && !formDisabled && (
                <p className="text-xs text-amber-600 font-medium mt-1">กรุณากรอกราคาก่อนบันทึก</p>
              )}
            </div>
            {!isCurrentBillSelfPickup() && <div className="min-w-0">
              <label className="block text-sm font-medium mb-1">ค่าส่ง</label>
              <input
                type="text"
                inputMode="decimal"
                value={shippingInput ?? formData.shipping_cost?.toLocaleString('th-TH', { maximumFractionDigits: 2 }) ?? ''}
                onChange={(e) => {
                  const value = e.target.value.replace(/,/g, '')
                  if (!/^\d*(\.\d{0,2})?$/.test(value)) return
                  setShippingInput(value)
                  setFormData({ ...formData, shipping_cost: parseFloat(value) || 0 })
                }}
                onWheel={(e) => (e.target as HTMLInputElement).blur()}
                onFocus={() => setShippingInput(formData.shipping_cost ? String(formData.shipping_cost) : '')}
                onBlur={() => setShippingInput(null)}
                step="0.01"
                placeholder="0"
                disabled={formDisabled || claimFinancialLocked || automaticShippingActive || conversionShippingLocked}
                className={`w-full px-3 py-2 border rounded-lg ${(formDisabled || claimFinancialLocked || automaticShippingActive || conversionShippingLocked) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${
                  formData.shipping_cost === 0 ? 'text-gray-400' : ''
                }`}
              />
              {conversionShippingLocked && <p className="mt-1 text-xs text-green-700">ค่าส่งผ่านขั้นตอนฝ่ายขายและตรวจเงินแล้ว</p>}
              {automaticShippingActive && <div className="mt-1 space-y-0.5 text-xs">
                {(shippingFeeSettings.auto_calculate_enabled || baseShippingWaived) && <p className="text-sky-600">ค่าส่งตามยอดซื้อ {standardShippingFee.toLocaleString('th-TH')} บาท{baseShippingWaived ? ' · ส่งฟรี เหลือ 0 บาท' : ''}</p>}
                {matchedShippingAreaRule && shippingFeeSettings.special_area_enabled && <p className="font-medium text-violet-700">ค่าขนส่ง{SHIPPING_AREA_TYPE_LABELS[matchedShippingAreaRule.area_type]} +{specialAreaSurcharge.toLocaleString('th-TH')} บาท</p>}
              </div>}
            </div>}
            <div className="min-w-0">
              <label className="block text-sm font-medium mb-1">
                ส่วนลด {discountType === 'percent' ? '(%)' : '(บาท)'}
              </label>
              <input
                type="number"
                value={formData.discount ?? ''}
                onChange={(e) => {
                  let val = parseFloat(e.target.value) || 0
                  // จำกัดค่า % ไม่เกิน 100
                  if (discountType === 'percent' && val > 100) val = 100
                  setFormData({ ...formData, discount: val })
                }}
                onWheel={(e) => (e.target as HTMLInputElement).blur()}
                onFocus={(e) => {
                  if (e.target.value === '0') {
                    e.target.value = ''
                  }
                }}
                onBlur={(e) => {
                  if (e.target.value === '') {
                    setFormData({ ...formData, discount: 0 })
                  }
                }}
                step="0.01"
                min="0"
                max={discountType === 'percent' ? '100' : undefined}
                placeholder="0"
                disabled={formDisabled || promotionDiscountLocked}
                className={`w-full px-3 py-2 border rounded-lg ${(formDisabled || promotionDiscountLocked) ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''} ${
                  formData.discount === 0 ? 'text-gray-400' : ''
                }`}
              />
              {usesDiscountApproval && Number(formData.discount || 0) > 0 && <div className="mt-2 space-y-1 text-xs">
                {discountCheckError ? <p role="alert" className="text-red-700">ตรวจสอบสิทธิ์ส่วนลดไม่ได้: {discountCheckError}</p> : !discountCheck ? <p>กำลังตรวจสอบสิทธิ์ส่วนลด...</p> : <>
                  <p className={discountCheck.approved ? 'font-semibold text-green-700' : 'font-semibold text-amber-700'}>{discountCheck.approved ? 'ส่วนลดอนุมัติแล้ว' : discountCheck.required ? DISCOUNT_STATUS[discountCheck.status] || discountCheck.status : discountCheck.legacy_unchanged ? 'ยอดเดิมก่อนใช้ระบบอนุมัติส่วนลด' : 'ส่วนลดตามกติกาโปรโมชั่น'}</p>
                  {discountCheck.reason && <p>เหตุผล: {discountCheck.reason}</p>}
                  {discountCheck.review_note && <p>ผลพิจารณา: {discountCheck.review_note}</p>}
                  {maySkipSlip(discountCheck, Number(discountPreview().header.total_amount)) && <p className="font-bold text-green-700">ไม่ต้องชำระเงิน — ส่วนลดอนุมัติแล้ว ไม่ต้องตรวจสลิป</p>}
                </>}
                {!formDisabled && !approvedPrebillPriceLocked && !promotionDiscountLocked && <button type="button" disabled={loading} onClick={() => setDiscountRequestOpen(true)} className="rounded-lg bg-amber-500 px-3 py-2 font-bold text-white disabled:opacity-50">บันทึกและขออนุมัติส่วนลด</button>}
              </div>}
              {promotionDiscountLocked && <p className="mt-1 text-xs font-medium text-blue-600">{claimFinancialLocked ? 'คงส่วนลดตามยอดเคลมที่อนุมัติแล้ว' : approvedPrebillPriceLocked ? 'คงส่วนลดโปรโมชั่นและส่วนลดพิเศษตามเอกสาร QT/PC ที่อนุมัติแล้ว' : 'คำนวณอัตโนมัติจากโปรโมชั่นที่เลือก'}</p>}
              {discountType === 'percent' && formData.discount > 0 && (
                <p className="text-xs text-gray-500 mt-1">
                  = {getDiscountInBaht(formData.price || 0, formData.discount, 'percent').toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท
                </p>
              )}
            </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-sm font-medium mb-1">วิธีการชำระ</label>
              <select
                value={formData.payment_method}
                onChange={(e) => setFormData({ ...formData, payment_method: e.target.value })}
                disabled={formDisabled}
                className={`w-full px-3 py-2 border rounded-lg ${formDisabled ? 'bg-gray-100 text-gray-500 cursor-not-allowed' : ''}`}
              >
                <option value="โอน">โอน</option>
                <option value="COD">COD</option>
              </select>
            </div>
            <div>
              {withholdingRequested && <div className="mb-2 space-y-1 text-sm">
                <div className="flex justify-between gap-2"><span>ยอดบิลรวม VAT</span><span>{paymentSummary.gross.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท</span></div>
                <div className="flex justify-between gap-2 text-amber-800"><span>หัก ณ ที่จ่าย 3%</span><span>{paymentSummary.withheld.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท</span></div>
              </div>}
              <label className="block text-sm font-medium mb-1">ยอดรับชำระสุทธิ</label>
              <input
                type="text"
                value={paymentSummary.receivable.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                readOnly
                className="w-full px-3 py-2 border-2 border-blue-300 rounded-lg bg-blue-50 font-bold text-lg"
              />
            </div>
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <label className="block text-sm font-medium">โปรโมชั่น</label>
                <span className={`rounded-full px-3 py-1 text-xs font-bold ${selectedPromotionIds.length > 0 ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-500'}`}>
                  เลือกแล้ว {selectedPromotionIds.length} โปรฯ
                </span>
              </div>
              <div className={`flex flex-1 flex-col rounded-xl border p-3 ${formDisabled || approvedPrebillPriceLocked ? 'bg-gray-100 text-gray-500' : 'bg-white'}`}>
                <div className="mb-3">
                  <p className="mb-1.5 text-xs font-semibold text-gray-500">โปรโมชั่นที่เลือก</p>
                  {selectedPromotionDefinitions.length === 0 ? (
                    <p className="rounded-lg border border-dashed px-3 py-2 text-sm text-gray-400">ยังไม่ได้เลือกโปรโมชั่น</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {selectedPromotionDefinitions.map((promotion) => {
                        const result = livePromotionResults.find((item) => item.promotion_id === promotion.id)
                        return (
                          <span key={promotion.id} className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold ${result?.checked && !result.passed ? 'border-red-200 bg-red-50 text-red-700' : 'border-blue-200 bg-blue-50 text-blue-700'}`}>
                            {promotion.name}{promotionApplicationLimit(promotion) > 1 && ` ×${promotionApplicationCounts[promotion.id] || 1}`}
                            {!formDisabled && !approvedPrebillPriceLocked && (
                              <button
                                type="button"
                                onClick={() => updateSelectedPromotions(selectedPromotionIds.filter((id) => id !== promotion.id))}
                                className="ml-0.5 rounded-full px-1 text-sm leading-none hover:bg-white/80"
                                aria-label={`ยกเลิกโปรโมชั่น ${promotion.name}`}
                                title="ยกเลิกโปรโมชั่นนี้"
                              >
                                ×
                              </button>
                            )}
                          </span>
                        )
                      })}
                    </div>
                  )}
                </div>
                <div className="grid flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
                  <div className="flex min-w-0 flex-col">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <p className="text-xs font-bold text-amber-700">★ โปรฯ ติดดาว</p>
                      <span className="text-[10px] text-amber-600">{featuredPromotions.length} รายการ</span>
                    </div>
                    <div className="relative min-h-56 flex-1 rounded-lg border border-amber-200 bg-amber-50/40">
                      <div className="absolute inset-0 space-y-1 overflow-y-auto p-1">
                      {featuredPromotions.length === 0
                        ? <p className="px-2 py-4 text-center text-xs text-gray-400">ยังไม่มีโปรฯ ติดดาว</p>
                        : featuredPromotions.map((promotion) => renderPromotionChoice(promotion, true))}
                      </div>
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-col">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <p className="text-xs font-bold text-gray-600">รายการโปรฯ ทั้งหมด</p>
                      <span className="text-[10px] text-gray-400">{promotions.length} รายการ</span>
                    </div>
                    <div className="relative min-h-56 flex-1 rounded-lg border bg-white">
                      <div className="absolute inset-0 space-y-1 overflow-y-auto p-1">
                      {promotions.length === 0
                        ? <p className="px-2 py-4 text-center text-xs text-gray-400">ยังไม่มีโปรโมชั่นที่เปิดใช้งาน</p>
                        : promotionsForSelection.map((promotion) => renderPromotionChoice(promotion, promotion.is_featured === true))}
                      </div>
                    </div>
                  </div>
                </div>
                {approvedPrebillPriceLocked && <p className="mt-2 text-xs font-medium text-blue-600">โปรโมชั่นถูกคัดลอกจาก QT/PC และล็อกไว้เพื่อรักษายอดที่อนุมัติแล้ว</p>}
              </div>
              {selectedPromotionIds.length > 0 && (
                <div className="mt-2 space-y-1">
                  {livePromotionResults.filter((result) => result.checked).map((result) => (
                    <p key={result.promotion_id} className={`text-xs ${result.passed ? 'text-emerald-600' : 'text-red-600'}`}>
                      {result.promotion_name}: {result.passed
                        ? `ผ่าน${result.expected_discount > 0 ? ` · ส่วนลด ${result.expected_discount.toLocaleString('th-TH')} บาท` : ''}`
                        : result.messages.join(' · ')}
                    </p>
                  ))}
                </div>
              )}
            </div>
          </div>
            {!viewOnly && (
              <div className="flex flex-nowrap items-center justify-start gap-2 self-end border-t pt-4 md:col-start-1 md:row-start-2">
          <button
            type="button"
            disabled={formDisabled || taxRequestLocked || withholdingRequested}
            onClick={() => { if (!taxRequestLocked && !withholdingRequested) setShowTaxInvoice(!showTaxInvoice) }}
            className={`shrink-0 px-3 sm:px-6 py-2 text-xs sm:text-sm rounded-lg font-medium transition-colors ${
              showTaxInvoice
                ? 'bg-blue-600 text-white'
                : 'bg-blue-100 text-blue-600 hover:bg-blue-200'
            }`}
          >
            ขอใบกำกับภาษี
          </button>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={withholdingRequested} disabled={formDisabled || taxRequestLocked} onChange={e => { setWithholdingRequested(e.target.checked); if(e.target.checked) setShowTaxInvoice(true) }} />หัก ณ ที่จ่าย 3%</label>
          {taxRequestLocked && <span className="text-xs text-gray-600">ผ่าน EasySlip แล้ว เพิ่มคำขอใหม่ไม่ได้ · แก้คำขอที่ส่งกลับใน TAX</span>}
                {!(nameLinesOnlyMode && order) && (
                  <>
        <button
          type="button"
          onClick={async (e) => {
            e.preventDefault()
            await handleSubmit(e as any)
          }}
          disabled={loading}
          className="shrink-0 px-3 sm:px-6 py-2 text-xs sm:text-sm bg-yellow-500 text-white rounded hover:bg-yellow-600 disabled:opacity-50"
        >
          {loading ? 'กำลังบันทึก...' : marketplaceCorrectionMode ? 'บันทึกการแก้ไข' : 'บันทึก (รอลงข้อมูล)'}
        </button>
        <button
          type="button"
          onClick={async (e) => {
            e.preventDefault()
            
            try {
              console.log('[บันทึกข้อมูลครบ] เริ่มต้นการบันทึก...')
              console.log('[บันทึกข้อมูลครบ] formData:', formData)
              console.log('[บันทึกข้อมูลครบ] items:', items)
              console.log('[บันทึกข้อมูลครบ] uploadedSlipPaths:', uploadedSlipPaths)
              
              // Validation สำหรับบันทึก "ข้อมูลครบ"
              if (!formData.channel_code || formData.channel_code.trim() === '') {
                setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเลือกช่องทาง' })
                return
              }

              if (shouldShowChannelName()) {
                if (!formData.customer_name || formData.customer_name.trim() === '') {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณากรอกชื่อช่องทาง' })
                  return
                }
              }
              if (CHANNELS_SHOW_ORDER_NO.includes(formData.channel_code)) {
                if (!formData.channel_order_no || formData.channel_order_no.trim() === '') {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณากรอกเลขคำสั่งซื้อ' })
                  return
                }
                {
                  const channelCode = (formData.channel_code || '').trim()
                  const orderNo = (formData.channel_order_no || '').trim()
                  const expected = channelOrderNoPrefixMap[channelCode] || []
                  if (expected.length > 0 && orderNo && !expected.some((p) => orderNo.startsWith(p))) {
                    setMessageModal({
                      open: true,
                      title: 'แจ้งเตือน',
                      message: `เลขคำสั่งซื้อไม่ตรงตามช่องทาง (ต้องขึ้นต้นด้วย: ${expected.join(', ')})`,
                    })
                    return
                  }
                }
                // ช่องทางใน CHANNELS_COMPLETE_TO_VERIFIED ไม่บังคับกรอกชื่อลูกค้าเมื่อบันทึกข้อมูลครบ
                if (!CHANNELS_COMPLETE_TO_VERIFIED.includes(formData.channel_code) && (!formData.customer_name || formData.customer_name.trim() === '')) {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณากรอกชื่อลูกค้า' })
                  return
                }
              }

              if (isCurrentBillSelfPickup()) {
                if (!formData.scheduled_pickup_at || !formData.scheduled_pickup_at.trim()) {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเลือกวันที่ เวลา นัดรับ' })
                  return
                }
              }

              // ช่องทาง SPTR, FSPTR, TTTR, LZTR บังคับกรอกเลขพัสดุ
              if (!isCurrentBillSelfPickup() && CHANNELS_ENABLE_TRACKING.includes(formData.channel_code)) {
                if (!formData.tracking_number || !formData.tracking_number.trim()) {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณากรอกเลขพัสดุ' })
                  return
                }
              }

              if (!isCurrentBillSelfPickup() && formData.tracking_number && formData.tracking_number.trim()) {
                const { data: dup, error } = await supabase
                  .from('or_orders')
                  .select('id')
                  .eq('tracking_number', formData.tracking_number.trim())
                  .neq('status', 'ยกเลิก')
                  .neq('id', order?.id || '00000000-0000-0000-0000-000000000000')
                  .limit(1)
                if (error) {
                  setMessageModal({ open: true, title: 'เกิดข้อผิดพลาด', message: error.message })
                  return
                }
                if (dup && dup.length > 0) {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'เลขพัสดุซ้ำกับรายการในระบบ' })
                  return
                }
              }

              const isAddressBlockedSave = isCustomerAddressDisabled()
              const isSkipCustomerFields = CHANNELS_SKIP_CUSTOMER_FIELDS.includes(formData.channel_code)
              const missingCustomerShippingFields = !isAddressBlockedSave && !isSkipCustomerFields
                ? getMissingCustomerShippingFields(formData, {
                    requireRecipientName: CHANNELS_SHOW_CHANNEL_NAME.includes(formData.channel_code),
                  })
                : []
              if (missingCustomerShippingFields.length > 0) {
                setMessageModal({
                  open: true,
                  title: 'ข้อมูลที่อยู่และเบอร์โทรไม่ครบ',
                  message: `กรุณากรอกข้อมูลต่อไปนี้ให้ครบก่อนบันทึก (ข้อมูลครบ):\n${missingCustomerShippingFields.map((field) => `• ${field}`).join('\n')}`,
                })
                return
              }

              console.log('[บันทึกข้อมูลครบ] เริ่ม match สินค้า...')

              // พยายาม match สินค้าก่อน (รองรับกรณีเลือกจาก dropdown หรือพิมพ์รหัส/ชื่อ)
              let hasUpdates = false
              const updatedItems = items.map((item, _index) => {
                if (!order?.source_marketplace_order_id && !item.product_id && item.product_name?.trim()) {
                  const searchName = item.product_name.toLowerCase().trim().replace(/\s+/g, ' ')
                  let matchedProduct = products.find(
                    p => p.product_code && p.product_code.toLowerCase().trim() === searchName
                  )
                  if (!matchedProduct) {
                    matchedProduct = products.find(
                      p => p.product_name.toLowerCase().trim().replace(/\s+/g, ' ') === searchName
                    )
                  }
                  if (!matchedProduct) {
                    matchedProduct = products.find(
                      p => {
                        const dbName = p.product_name.toLowerCase().trim().replace(/\s+/g, ' ')
                        return dbName.includes(searchName) || searchName.includes(dbName)
                      }
                    )
                  }
                  if (matchedProduct) {
                    hasUpdates = true
                    const autoPrice = isManualPriceChannel
                      ? (item.unit_price || 0)
                      : getAutoProductPrice(String(matchedProduct.id), formData.channel_code)
                    return { ...item, product_id: matchedProduct.id, product_name: matchedProduct.product_name, unit_price: autoPrice }
                  }
                }
                return item
              })
              
              console.log('[บันทึกข้อมูลครบ] hasUpdates:', hasUpdates)

              const itemsToValidate = hasUpdates ? updatedItems : items

              // ตรวจสอบรายการสินค้า
              const itemsWithProduct = itemsToValidate.filter(item => item.product_id)
              console.log('[บันทึกข้อมูลครบ] itemsWithProduct:', itemsWithProduct.length)
              if (itemsWithProduct.length === 0) {
                const hasItems = itemsToValidate.length > 0
                if (hasItems) {
                  setProductSelectAlertOpen(true)
                } else {
                  setMessageModal({ open: true, title: 'แจ้งเตือน', message: 'กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ' })
                }
                return
              }

              // ตรวจสอบว่ารายการสินค้ามีราคา/หน่วยหรือไม่
              if (!claimFinancialLocked && isManualPriceChannel) {
                if (!formData.price || formData.price <= 0) {
                  setMessageModal({
                    open: true,
                    title: 'แจ้งเตือน',
                    message: 'กรุณากรอกราคาที่ข้อมูลการชำระเงิน',
                  })
                  return
                }
              } else if (!claimFinancialLocked) {
                const itemsWithoutPrice = itemsWithProduct.filter(item => (!item.unit_price || item.unit_price <= 0) && !isCondoSubRow(item) && !(item as { is_free?: boolean }).is_free)
                if (itemsWithoutPrice.length > 0) {
                  const itemNames = itemsWithoutPrice.map(item => item.product_name || 'สินค้า').join(', ')
                  setMessageModal({
                    open: true,
                    title: 'แจ้งเตือน',
                    message: `กรุณากรอกราคา/หน่วยสำหรับรายการสินค้าทั้งหมด\n\nรายการที่ยังไม่มีราคา:\n${itemNames}`,
                  })
                  return
                }
              }

              // ตรวจสอบว่ารายการสินค้าที่เลือกแล้ว กรอกข้อมูลครบทุกฟิลด์ที่เปิดใช้งาน (ยกเว้น บรรทัด1-3, หมายเหตุ, ไฟล์แนบ) — สินค้าฟรียังต้องกรอก สีหมึก/ลาย/ฟอนต์/จำนวน
              const requireCoverPattern = !claimFinancialLocked && !order?.source_marketplace_order_id &&
                !(order as (Order & { web_import_snapshot?: unknown }) | undefined)?.web_import_snapshot
              const missingFieldItemsComplete: { index: number; productName: string; missingFields: string[] }[] = []
              itemsWithProduct.forEach((item) => {
                const itemIndex = itemsToValidate.indexOf(item)
                const missing: string[] = []
                if (isFieldEnabled(itemIndex, 'ink_color') && !item.ink_color?.trim()) {
                  missing.push('สีหมึก')
                }
                // ลาย (cartoon_pattern) — อนุญาตให้กรอก "0" ได้
                if (isFieldEnabled(itemIndex, 'cartoon_pattern') && !item.cartoon_pattern?.trim()) {
                  missing.push('ลาย (หากไม่ต้องการเลือกลาย กรุณาใส่เลข 0)')
                }
                // ฟอนต์ — อนุญาตให้กรอก "0" ได้
                if (isFieldEnabled(itemIndex, 'font') && !item.font?.trim()) {
                  missing.push('ฟอนต์ (หากไม่ต้องการเลือกฟอนต์ กรุณาใส่เลข 0)')
                }
                if (!isCondoSubRow(item) && isFieldEnabled(itemIndex, 'quantity') && (!item.quantity || item.quantity <= 0)) {
                  missing.push('จำนวน')
                }
                // สถานะ "Override เปิด (บังคับกรอก)" ตรวจทุกฟิลด์ที่ระบุเพิ่มเติม
                // (สถานะ Override เปิดเดิมยังคงพฤติกรรมเดิม เพื่อไม่กระทบการเปิดบิลปัจจุบัน)
                const requireWhenEmpty = (fieldKey: string, label: string, empty: boolean) => {
                  if (isFieldRequired(itemIndex, fieldKey) && empty && !missing.includes(label)) missing.push(label)
                }
                requireWhenEmpty('product_name', 'ชื่อสินค้า', !item.product_name?.trim())
                requireWhenEmpty('ink_color', 'สีหมึก', !item.ink_color?.trim())
                requireWhenEmpty('layer', 'ชั้น', !item.product_type?.trim())
                requireWhenEmpty('cartoon_pattern', 'ลาย', !item.cartoon_pattern?.trim())
                requireWhenEmpty('line_pattern', 'ลายเส้น', !item.line_pattern?.trim())
                requireWhenEmpty('font', 'ฟอนต์', !item.font?.trim())
                if (!(order?.source_marketplace_order_id && item.no_name_line)) requireWhenEmpty('line_1', 'บรรทัด 1', !item.line_1?.trim())
                if (!(order?.source_marketplace_order_id && item.no_name_line)) requireWhenEmpty('line_2', 'บรรทัด 2', !item.line_2?.trim())
                if (!(order?.source_marketplace_order_id && item.no_name_line)) requireWhenEmpty('line_3', 'บรรทัด 3', !item.line_3?.trim())
                requireWhenEmpty('quantity', 'จำนวน', !item.quantity || item.quantity <= 0)
                requireWhenEmpty('unit_price', 'ราคา/หน่วย', !claimFinancialLocked && !isCondoSubRow(item) && !(item as { is_free?: boolean }).is_free && (!item.unit_price || item.unit_price <= 0))
                if (requireCoverPattern && coverProduct && String(item.product_id) === String(coverProduct.id) &&
                    isFieldEnabled(itemIndex, 'notes') && !readCoverPattern(item.notes || '').code) {
                  missing.push('กรุณาเลือกลายปก WC1–WC9 ให้เหลือรหัสเดียวในหมายเหตุ')
                } else {
                  requireWhenEmpty('notes', 'หมายเหตุ', !item.notes?.trim())
                }
                requireWhenEmpty('attachment', 'ไฟล์แนบ', !item.file_attachment?.trim())
                if (missing.length > 0) {
                  missingFieldItemsComplete.push({
                    index: itemIndex + 1,
                    productName: item.product_name || 'สินค้า',
                    missingFields: missing,
                  })
                }
              })
              if (missingFieldItemsComplete.length > 0) {
                const details = missingFieldItemsComplete
                  .map(m => `รายการที่ ${m.index} (${m.productName}): ${m.missingFields.join(', ')}`)
                  .join('\n')
                setMessageModal({
                  open: true,
                  title: 'แจ้งเตือน',
                  message: `กรุณากรอกข้อมูลให้ครบทุกช่อง\n\n${details}`,
                })
                return
              }

              // ตรวจสอบว่ารายการสินค้าที่ไม่ได้ติ๊ก "ไม่รับชื่อ" ต้องกรอกบรรทัด 1-3 อย่างน้อย 1 ช่อง (รวมสินค้าฟรี)
              const itemsNoNameNotCheckedComplete = itemsWithProduct.filter((item) => {
                const itemIndex = itemsToValidate.indexOf(item)
                const noName = !!(item as { no_name_line?: boolean }).no_name_line
                if (noName) return false
                if (!isFieldEnabled(itemIndex, 'line_1')) return false
                return !item.line_1?.trim() && !item.line_2?.trim() && !item.line_3?.trim()
              })
              if (itemsNoNameNotCheckedComplete.length > 0) {
                const details = itemsNoNameNotCheckedComplete
                  .map(item => `- ${item.product_name || 'สินค้า'} (รายการที่ ${itemsToValidate.indexOf(item) + 1})`)
                  .join('\n')
                setMessageModal({
                  open: true,
                  title: 'แจ้งเตือน',
                  message: `มีรายการที่ไม่ได้กรอกชื่อ กรุณาติ๊ก "ไม่รับชื่อ" ที่รายการสินค้า\n\n${details}`,
                })
                return
              }

              const completionDiscount = await validateDiscountCompletion()
              const skipSlipForZero = !!completionDiscount && maySkipSlip(completionDiscount, Number(discountPreview().header.total_amount))

              // ตรวจสอบสลิปโอน — ช่องทาง SHOP PICKUP / SHOP SHIPPING บังคับอัพโหลดสลิปก่อนกด บันทึก(ข้อมูลครบ)
              if (formData.payment_method === 'โอน' && !skipSlipForZero) {
                const channelCode = formData.channel_code?.trim() || ''
                // บล็อกการเปิดบิล: ช่องทาง "โอนเข้าบัญชีตรง" ต้องผูกบัญชีธนาคาร active ก่อน
                // ไม่งั้นสลิปจะไม่ถูกตรวจยอดผ่าน EasySlip อย่างถูกต้อง (fallback ไปบัญชีผิดตัว)
                // ใช้ค่า receive_transfer จาก DB (migration 280) ถ้ามี; ถ้ายังไม่รัน migration ใช้ hardcoded เดิม
                const chMeta = channelMeta[channelCode]
                const channelReceivesTransfer = chMeta
                  ? chMeta.receive_transfer
                  : !CHANNELS_NO_BANK_ACCOUNT_REQUIRED.includes(channelCode)
                if (channelReceivesTransfer) {
                  const { data: linkRows, error: linkErr } = await supabase
                    .from('bank_settings_channels')
                    .select('bank_setting_id')
                    .eq('channel_code', channelCode)
                  let hasActiveLinkedBank = false
                  if (!linkErr && linkRows && linkRows.length > 0) {
                    const ids = linkRows.map((r: { bank_setting_id: string }) => r.bank_setting_id)
                    const { data: activeBank } = await supabase
                      .from('bank_settings')
                      .select('id')
                      .in('id', ids)
                      .eq('is_active', true)
                      .limit(1)
                    hasActiveLinkedBank = !!(activeBank && activeBank.length > 0)
                  }
                  if (!hasActiveLinkedBank) {
                    const channelName = channels.find((c) => c.channel_code === channelCode)?.channel_name || channelCode
                    setMessageModal({
                      open: true,
                      title: 'ยังไม่ได้ผูกบัญชีธนาคาร',
                      message: `ช่องทาง "${channelName}" ยังไม่ได้ผูกกับบัญชีธนาคาร จึงไม่สามารถตรวจสอบยอดเงินผ่าน EasySlip ได้\n\nกรุณาตั้งค่าที่ ตั้งค่า → ตั้งค่าข้อมูลธนาคาร ก่อนเปิดบิล`,
                    })
                    return
                  }
                }
                if (CHANNELS_SHOW_SLIP_UPLOAD.includes(channelCode) && uploadedSlipPaths.length === 0) {
                  setMessageModal({
                    open: true,
                    title: 'แจ้งเตือน',
                    message: 'กรุณาอัพโหลดสลิปโอนเงิน',
                  })
                  return
                }
                // ช่องทางใน CHANNELS_COMPLETE_TO_VERIFIED (ที่ไม่ใช่ SHOP/SHOPP) บันทึก "ข้อมูลครบ" ไป "ตรวจสอบแล้ว" โดยตรง ไม่บังคับสลิป
                if (!CHANNELS_COMPLETE_TO_VERIFIED.includes(channelCode)) {
                  const { data: bscData, error: bscError } = await supabase
                    .from('bank_settings_channels')
                    .select('bank_setting_id')
                    .eq('channel_code', channelCode)
                  if (bscError) {
                    if (uploadedSlipPaths.length === 0) {
                      setMessageModal({
                        open: true,
                        title: 'แจ้งเตือน',
                        message: 'กรุณาอัพโหลดสลิปโอนเงิน',
                      })
                      return
                    }
                  } else if (bscData && bscData.length > 0) {
                    const ids = bscData.map((r: { bank_setting_id: string }) => r.bank_setting_id)
                    const { data: activeBank } = await supabase
                      .from('bank_settings')
                      .select('id')
                      .in('id', ids)
                      .eq('is_active', true)
                      .limit(1)
                    const channelHasSlipVerification = !!(activeBank && activeBank.length > 0)
                    if (channelHasSlipVerification && uploadedSlipPaths.length === 0) {
                      setMessageModal({
                        open: true,
                        title: 'แจ้งเตือน',
                        message: 'กรุณาอัพโหลดสลิปโอนเงิน',
                      })
                      return
                    }
                  }
                }
              }

              // Show verification popup if there are slips to verify
              let verificationPopup: HTMLElement | null = null
              if (uploadedSlipPaths.length > 0 && !skipSlipForZero) {
                verificationPopup = document.createElement('div')
                verificationPopup.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50'
                verificationPopup.innerHTML = `
                  <div class="bg-white p-6 rounded-lg shadow-lg max-w-md">
                    <div class="flex items-center space-x-4">
                      <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500"></div>
                      <div>
                        <h3 class="text-lg font-semibold">กำลังตรวจสอบสลิป...</h3>
                        <p class="text-sm text-gray-600">กรุณารอสักครู่ กำลังตรวจสอบสลิป ${uploadedSlipPaths.length} ใบ</p>
                      </div>
                    </div>
                  </div>
                `
                document.body.appendChild(verificationPopup)
              }
              
              try {
                if (hasUpdates) {
                  console.log('[บันทึกข้อมูลครบ] มีการอัพเดต items กำลัง setItems...')
                  setItems(updatedItems)
                  setTimeout(async () => {
                    console.log('[บันทึกข้อมูลครบ] เรียก handleSubmitInternal หลังจาก setItems...')
                    await handleSubmitInternal(updatedItems, 'ลงข้อมูลเสร็จสิ้น')
                    if (verificationPopup) {
                      document.body.removeChild(verificationPopup)
                    }
                  }, 100)
                } else {
                  console.log('[บันทึกข้อมูลครบ] ไม่มีการอัพเดต items เรียก handleSubmitInternal ทันที...')
                  await handleSubmitInternal(items, 'ลงข้อมูลเสร็จสิ้น')
                  if (verificationPopup) {
                    document.body.removeChild(verificationPopup)
                  }
                }
              } catch (error: any) {
                if (verificationPopup) {
                  document.body.removeChild(verificationPopup)
                }
                throw error
              }
            } catch (error: any) {
              console.error('[บันทึกข้อมูลครบ] Error:', error)
              setMessageModal({ open: true, title: 'บันทึกไม่สำเร็จ', message: error.message || String(error) })
            }
          }}
          disabled={loading}
          className="shrink-0 px-3 sm:px-6 py-2 text-xs sm:text-sm bg-green-500 text-white rounded hover:bg-green-600 disabled:opacity-50"
        >
          {loading ? 'กำลังบันทึก...' : 'บันทึก (ข้อมูลครบ)'}
        </button>
                  </>
                )}
              </div>
            )}
        </div>
      </div>

      {withholdingRequested && <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">บิลนี้ขอใบกำกับภาษี และรอหนังสือรับรองหัก ณ ที่จ่ายจากลูกค้า 3% จำนวน {paymentSummary.withheld.toFixed(2)} บาท · ยอดรับชำระ {paymentSummary.receivable.toFixed(2)} บาท</div>}
      {!viewOnly && showTaxInvoice && (
      <div className="bg-white p-6 rounded-lg shadow">
        <h3 className="text-xl font-bold mb-4">ข้อมูลใบกำกับภาษี</h3>
        {showTaxInvoice && (
          <div className="border-2 border-blue-200 rounded-lg p-4 bg-blue-50">
            <h4 className="font-semibold text-blue-800 mb-3">ข้อมูลสำหรับใบกำกับภาษี</h4>
            <div className="space-y-3">
              <TaxInvoiceFields value={taxInvoiceData} disabled={formDisabled || taxRequestLocked || !!(order?.billing_details as Record<string, unknown> | null)?.tax_workflow || !!(order?.billing_details as Record<string, unknown> | null)?.account_confirmed_tax} onChange={next => setTaxInvoiceData(prev => ({ ...prev, ...next }))} />
              <div>
                <label className="block text-sm font-medium mb-1">รายการสินค้าในใบกำกับ</label>
                <div className="border rounded-lg p-3 bg-gray-50">
                  {items.filter(item => (item.product_id || item.product_name) && !isCondoSubRow(item)).length > 0 ? (
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b">
                          <th className="text-center p-2" style={{ width: '8%' }}>ลำดับ</th>
                          <th className="text-left p-2">ชื่อสินค้า</th>
                          <th className="text-right p-2 pl-2 pr-4" style={{ width: '15%' }}>จำนวน</th>
                          <th className="text-right p-2 pl-2 pr-4" style={{ width: '20%' }}>ราคา/หน่วย</th>
                          <th className="text-right p-2 pl-2 pr-4" style={{ width: '20%' }}>รวม</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items
                          .filter(item => (item.product_id || item.product_name) && !isCondoSubRow(item))
                          .map((item, idx) => {
                            const quantity = item.quantity || 1
                            const unitPrice = item.unit_price || 0
                            const total = quantity * unitPrice
                            return (
                              <tr key={idx} className="border-b">
                                <td className="p-2 text-center">{idx + 1}</td>
                                <td className="p-2">{item.product_name || '-'}</td>
                                <td className="p-2 pl-2 pr-4 text-right">{quantity}</td>
                                <td className="p-2 pl-2 pr-4 text-right">{unitPrice.toLocaleString('th-TH', { minimumFractionDigits: 2 })}</td>
                                <td className="p-2 pl-2 pr-4 text-right font-semibold">{total.toLocaleString('th-TH', { minimumFractionDigits: 2 })}</td>
                              </tr>
                            )
                          })}
                      </tbody>
                      <tfoot>
                        {(() => {
                          const itemsSubtotal = items
                            .filter(item => (item.product_id || item.product_name) && !isCondoSubRow(item))
                            .reduce((sum, item) => {
                              const quantity = item.quantity || 1
                              const unitPrice = item.unit_price || 0
                              return sum + (quantity * unitPrice)
                            }, 0)
                          // ฐานคำนวณส่วนลด: ช่องทางกรอกราคาเอง ใช้ราคาที่กรอก, อื่น ๆ ใช้ยอดสินค้า
                          const basePrice = isManualPriceChannel ? (formData.price || 0) : itemsSubtotal
                          const discountBaht = getDiscountInBaht(basePrice, formData.discount || 0, discountType)
                          const shipping = formData.shipping_cost || 0
                          // ยอดรวม (รวม VAT) = ยอดสินค้า - ส่วนลด + ค่าขนส่ง (สอดคล้องกับยอดรวมบิล)
                          const grandTotal = paymentSummary.gross
                          const netAmount = paymentSummary.base
                          const vatAmount = paymentSummary.vat

                          return (
                            <>
                              <tr className="border-t">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ราคาสินค้า:</td>
                                <td className="p-2 pl-2 pr-4 text-right">
                                  {itemsSubtotal.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                              <tr className="border-t">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ส่วนลด:</td>
                                <td className="p-2 pl-2 pr-4 text-right text-red-600">
                                  {discountBaht > 0 ? '-' : ''}{discountBaht.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                              <tr className="border-t">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ค่าขนส่ง:</td>
                                <td className="p-2 pl-2 pr-4 text-right">
                                  {shipping.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                              <tr className="border-t">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ราคาก่อนภาษี:</td>
                                <td className="p-2 pl-2 pr-4 text-right">
                                  {netAmount.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                              <tr className="border-t">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ภาษีมูลค่าเพิ่ม {paymentVatRate}%:</td>
                                <td className="p-2 pl-2 pr-4 text-right">
                                  {vatAmount.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                              <tr className="border-t">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ยอดบิลรวม VAT:</td>
                                <td className="p-2 pl-2 pr-4 text-right">
                                  {grandTotal.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                              {withholdingRequested && <tr className="border-t text-amber-800">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">หัก ณ ที่จ่าย 3%:</td>
                                <td className="p-2 pl-2 pr-4 text-right">{paymentSummary.withheld.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              </tr>}
                              <tr className="border-t font-bold text-lg text-blue-700">
                                <td colSpan={4} className="p-2 pl-2 pr-4 text-right">ยอดรับชำระสุทธิ:</td>
                                <td className="p-2 pl-2 pr-4 text-right">{paymentSummary.receivable.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                              </tr>
                            </>
                          )
                        })()}
                      </tfoot>
                    </table>
                  ) : (
                    <p className="text-gray-500 text-sm">ยังไม่มีรายการสินค้า กรุณาเพิ่มรายการสินค้าก่อน</p>
                  )}
                </div>
                <textarea
                  disabled={marketplaceCorrectionMode}
                  value={taxInvoiceData.items_note}
                  onChange={(e) => setTaxInvoiceData({ ...taxInvoiceData, items_note: e.target.value })}
                  rows={2}
                  className="w-full px-3 py-2 border rounded-lg mt-2"
                  placeholder="หมายเหตุเพิ่มเติม (ถ้ามี)"
                />
              </div>
            </div>
          </div>
        )}

      </div>
      )}

      <div className="flex gap-4 flex-wrap items-center">
        {viewOnly ? (
          <button
            type="button"
            onClick={onCancel}
            className="px-6 py-2 bg-gray-500 text-white rounded hover:bg-gray-600"
          >
            กลับ
          </button>
        ) : nameLinesOnlyMode && order ? (
          <p className="text-sm text-gray-600">
            ใช้ปุ่ม <span className="font-semibold text-blue-700">บันทึกการแก้ไข</span> ด้านบนของหน้าแก้ไขบิล
          </p>
        ) : (
        <>
        {order && <button
          type="button"
          onClick={(e) => {
            e.preventDefault()
            setCancelOrderModalOpen(true)
          }}
          disabled={loading}
          className="px-6 py-2 bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50"
        >
          ยกเลิกบิล
        </button>}
        </>
        )}
      </div>
    </form>

    <CancelOrderModal
      open={cancelOrderModalOpen}
      order={order || null}
      onClose={() => setCancelOrderModalOpen(false)}
      onConfirm={async (targetOrder) => {
        if (!user) throw new Error('ไม่พบข้อมูลผู้ใช้งาน')
        await cancelOrderWithAudit(targetOrder.id, user)
      }}
      onDone={onSave}
    />

    {verificationModal && (
      <VerificationResultModal
        open
        onClose={async () => {
          if (verificationModal.type === 'over_transfer' && verificationModal.orderId) {
            const { error } = await supabase.rpc('or_apply_payment_review_status', { p_order_id: verificationModal.orderId, p_status: 'ตรวจสอบไม่ผ่าน', p_source: 'easyslip' })
            if (error) {
              console.error('Error updating order status:', error)
              setMessageModal({ open: true, title: 'อัปเดตสถานะไม่สำเร็จ', message: error.message })
            } else {
              // สลับไปแท็บ "ตรวจสอบไม่ผ่าน" เพื่อให้ผู้ใช้เห็นบิลที่เพิ่งปฏิเสธโอนเกิน
              onSave({ switchToTab: 'complete' })
              setVerificationModal(null)
              return
            }
          }
          setVerificationModal(null)
          // บันทึกสำเร็จ: อยู่หน้าสร้าง/แก้ไข และ reset form เพื่อเปิดบิลต่อได้ทันที
          onSave({ stayOnCreate: true })
        }}
        type={verificationModal.type}
        accountMatch={verificationModal.accountMatch}
        bankCodeMatch={verificationModal.bankCodeMatch}
        amountStatus={verificationModal.amountStatus}
        orderAmount={verificationModal.orderAmount}
        totalAmount={verificationModal.totalAmount}
        overpayAmount={verificationModal.overpayAmount}
        errors={verificationModal.errors}
        validationErrors={verificationModal.validationErrors}
        statusMessage={verificationModal.statusMessage}
        onConfirmOverpay={
          verificationModal.type === 'over_transfer' && verificationModal.orderId && verificationModal.overpayAmount != null
            ? async (bankDetails) => {
                setConfirmingOverpay(true)
                try {
                  const refundData = {
                    order_id: verificationModal.orderId,
                    amount: verificationModal.overpayAmount,
                    reason: `โอนเกิน (ยอดบิล: ฿${verificationModal.orderAmount.toLocaleString()}, สลิป: ฿${verificationModal.totalAmount.toLocaleString()})`,
                    status: 'pending' as const,
                    refund_recipient_account_name: bankDetails.refund_recipient_account_name,
                    refund_recipient_bank: bankDetails.refund_recipient_bank,
                    refund_recipient_account_number: bankDetails.refund_recipient_account_number,
                    refund_recipient_reason: bankDetails.refund_recipient_reason.trim(),
                    refund_request_link: bankDetails.refund_request_link,
                  }

                  // เช็คว่ามี pending refund ของ order นี้อยู่แล้วหรือไม่ — ถ้ามีให้อัพเดตแทน insert
                  const { data: existingRefund } = await supabase
                    .from('ac_refunds')
                    .select('id')
                    .eq('order_id', verificationModal.orderId)
                    .eq('status', 'pending')
                    .limit(1)
                    .maybeSingle()

                  if (existingRefund) {
                    const { error: refundError } = await supabase
                      .from('ac_refunds')
                      .update({
                        amount: refundData.amount,
                        reason: refundData.reason,
                        refund_recipient_account_name: refundData.refund_recipient_account_name,
                        refund_recipient_bank: refundData.refund_recipient_bank,
                        refund_recipient_account_number: refundData.refund_recipient_account_number,
                        refund_recipient_reason: refundData.refund_recipient_reason,
                        refund_request_link: refundData.refund_request_link,
                      })
                      .eq('id', existingRefund.id)
                    if (refundError) throw new Error(refundError.message)
                  } else {
                    const { error: refundError } = await supabase.from('ac_refunds').insert(refundData)
                    if (refundError) throw new Error(refundError.message)
                  }
                  let overpayStatus: OrderStatus = 'ตรวจสอบแล้ว'
                  const { data: overMeta } = await supabase
                    .from('or_orders')
                    .select('channel_code, requires_confirm_design, admin_user')
                    .eq('id', verificationModal.orderId)
                    .maybeSingle()
                  if (overMeta) {
                    const ownerRole = await fetchOrderOwnerSalesRole(supabase, overMeta.admin_user)
                    overpayStatus = computePostSlipVerificationStatus(
                      ownerRole,
                      overMeta.channel_code,
                      overMeta.requires_confirm_design,
                      { fallbackNonPumpNonSales: 'ตรวจสอบแล้ว' },
                    )
                  }
                  const { error: updateError } = await supabase.rpc('or_apply_payment_review_status', { p_order_id: verificationModal.orderId, p_status: overpayStatus, p_source: 'overpayment_request' })
                  if (updateError) throw new Error(updateError.message)
                  setVerificationModal(null)
                  onSave({ stayOnCreate: true })
                  window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
                } catch (err: any) {
                  console.error('Error confirming overpay:', err)
                  setMessageModal({ open: true, title: 'ส่งคำขอโอนคืนไม่สำเร็จ', message: String(err?.message || err) })
                } finally {
                  setConfirmingOverpay(false)
                }
              }
            : undefined
        }
        confirmingOverpay={confirmingOverpay}
        onConfirmNoRefund={verificationModal.type === 'over_transfer' && verificationModal.orderId ? async (details) => {
          setConfirmingOverpay(true)
          try {
            const { error } = await supabase.rpc('submit_overpayment_waiver', {
              p_order_id: verificationModal.orderId,
              p_reason: details.reason,
              p_evidence_url: details.evidenceUrl,
            })
            if (error) throw error
            setVerificationModal(null)
            onSave({ stayOnCreate: true })
            setMessageModal({ open: true, title: 'ส่งคำขอแล้ว', message: 'ส่งให้บัญชีรับรองลูกค้าไม่รับเงินคืนแล้ว ต้องรออนุมัติก่อนนำเข้าใบงาน' })
            window.dispatchEvent(new CustomEvent('sidebar-refresh-counts'))
          } catch (error: any) {
            setMessageModal({ open: true, title: 'ส่งคำขอไม่สำเร็จ', message: error?.message || String(error) })
          } finally { setConfirmingOverpay(false) }
        } : undefined}
      />
    )}

    <Modal
      open={importModalOpen}
      onClose={() => {
        if (!importBusy) setImportModalOpen(false)
      }}
      contentClassName="max-w-2xl"
      closeOnBackdropClick={!importBusy}
    >
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-bold">{importMode === 'wy' ? 'Import Order (WY)' : 'Import Orders from File'}</h3>
          <button
            type="button"
            onClick={() => {
              if (!importBusy) setImportModalOpen(false)
            }}
            className="text-gray-500 hover:text-red-500 text-xl"
          >
            ×
          </button>
        </div>
        {importMode === 'standard-pgtr' ? (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">
              รองรับ Template Standard / PGTR และ TRKIDS Web (.xlsx)
            </p>
            <input
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={(e) => {
                const file = e.target.files?.[0] || null
                setImportFile(file)
                setImportSummary(null)
              }}
              className="block w-full text-sm"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => importFile && handleSmartImport(importFile)}
                disabled={!importFile || importBusy}
                className="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium"
              >
                {importBusy ? 'กำลังนำเข้า...' : 'นำเข้า'}
              </button>
              {importFile && (
                <span className="text-xs text-gray-500">
                  ไฟล์: {importFile.name}
                </span>
              )}
            </div>
            {importSummary && (
              <div className="bg-gray-50 border rounded-lg p-3 text-sm whitespace-pre-line text-gray-700">
                {importSummary}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-gray-600">
              เลือกไฟล์ CSV ของ WY แล้วกดนำเข้า
            </p>
            <input
              type="file"
              accept=".csv,.tsv,text/csv,text/tab-separated-values"
              onChange={(e) => {
                const file = e.target.files?.[0] || null
                setWyFile(file)
                setWyStatus('')
                setImportSummary(null)
              }}
              className="block w-full text-sm"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => wyFile && handleWyConvert(wyFile)}
                disabled={!wyFile || importBusy}
                className="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium"
              >
                {importBusy ? 'กำลังนำเข้า...' : 'นำเข้า'}
              </button>
              {wyFile && (
                <span className="text-xs text-gray-500">
                  ไฟล์: {wyFile.name}
                </span>
              )}
            </div>
            {wyStatus && (
              <div className="text-sm text-gray-700">{wyStatus}</div>
            )}
            {importSummary && (
              <div role="status" className="bg-gray-50 border rounded-lg p-3 text-sm whitespace-pre-line text-gray-700">
                {importSummary}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>

    <Modal
      open={importDuplicateModal.open}
      onClose={() => setImportDuplicateModal({ open: false, entries: [] })}
      contentClassName="max-w-lg"
      stackClassName="z-[60]"
    >
      <div className="p-5 space-y-3">
        <h3 className="text-lg font-bold text-amber-900">เลขบิลจากไฟล์ซ้ำในระบบ</h3>
        <p className="text-sm text-gray-600">
          รายการต่อไปนี้ไม่ถูกบันทึก — เลขบิลในไฟล์ (WY / PGTR) มีในระบบแล้ว
        </p>
        <ul className="max-h-60 overflow-y-auto text-sm space-y-2 border border-amber-200 rounded-lg p-3 bg-amber-50/80">
          {importDuplicateModal.entries.map((e, idx) => (
            <li key={`${e.billNo}-${idx}`} className="text-gray-800">
              <span className="font-mono font-semibold">{e.billNo}</span>
              <span className="text-gray-500"> — {e.channelCode} / {e.customerName}</span>
            </li>
          ))}
        </ul>
        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={() => setImportDuplicateModal({ open: false, entries: [] })}
            className="px-4 py-2 rounded-lg bg-gray-800 text-white text-sm hover:bg-gray-900"
          >
            ตกลง
          </button>
        </div>
      </div>
    </Modal>

    {/* ยืนยันเปิดบิล เมื่อปุ่มออกแบบกับลิงก์ไฟล์แนบไม่สอดคล้องกัน */}
    <Modal
      open={designAttachmentConfirm != null}
      onClose={() => setDesignAttachmentConfirm(null)}
      contentClassName="max-w-md"
    >
      <div className="p-6">
        <h3 className="text-lg font-semibold text-amber-800 mb-2">{designAttachmentConfirm?.title}</h3>
        <p className="text-gray-700 text-sm whitespace-pre-line">{designAttachmentConfirm?.message}</p>
        <div className="mt-5 flex justify-end gap-3">
          <button
            type="button"
            onClick={() => setDesignAttachmentConfirm(null)}
            disabled={loading}
            className="px-4 py-2 rounded-lg bg-gray-200 text-gray-700 hover:bg-gray-300 disabled:opacity-50 transition-colors"
          >
            กลับไปแก้ไข
          </button>
          <button
            type="button"
            onClick={async () => {
              if (!designAttachmentConfirm) return
              const pendingItems = designAttachmentConfirm.itemsToSave
              setDesignAttachmentConfirm(null)
              await handleSubmitInternal(pendingItems, 'ลงข้อมูลเสร็จสิ้น', true)
            }}
            disabled={loading}
            className="px-4 py-2 rounded-lg bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50 transition-colors"
          >
            ยืนยันเปิดบิล
          </button>
        </div>
      </div>
    </Modal>

    {/* Modal แจ้งเตือนทั่วไป (แทน alert เช่น กรุณาอัพโหลดสลิปโอนเงิน) */}
    <Modal
      open={messageModal.open}
      onClose={() => setMessageModal((prev) => ({ ...prev, open: false }))}
      contentClassName="max-w-md"
    >
      <div className="p-6">
        <h3 className="text-lg font-semibold text-gray-900 mb-2">{messageModal.title}</h3>
        <p className="text-gray-700 text-sm whitespace-pre-line">{messageModal.message}</p>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => setMessageModal((prev) => ({ ...prev, open: false }))}
            className="px-4 py-2 rounded-lg bg-blue-500 text-white hover:bg-blue-600 transition-colors"
          >
            ตกลง
          </button>
        </div>
      </div>
    </Modal>

    <Modal
      open={claimModalOpen}
      onClose={() => setClaimModalOpen(false)}
      contentClassName="max-w-[96vw] w-full max-h-[90vh] flex flex-col"
      closeOnBackdropClick
    >
      <div className="p-5 flex flex-col flex-1 min-h-0">
        <h3 className="text-lg font-bold mb-4">เคลม — ส่งขออนุมัติ</h3>
        {claimStep === 1 && (
          <>
            <p className="text-sm text-gray-600 mb-3">#1 เลือกบิลอ้างอิงที่ต้องการนำไปเคลม</p>
            <div className="flex gap-3 mb-3 flex-wrap">
              <input
                type="text"
                placeholder="ค้นหาเลขบิล / REQ / ชื่อลูกค้า / เลขคำสั่งซื้อ"
                value={claimFilterSearch}
                onChange={(e) => setClaimFilterSearch(e.target.value)}
                className="flex-1 min-w-[180px] px-3 py-2 border rounded-lg"
              />
              <select
                value={claimFilterChannel}
                onChange={(e) => setClaimFilterChannel(e.target.value)}
                className="px-3 py-2 border rounded-lg"
              >
                <option value="">ทุกช่องทาง</option>
                {channels.map((ch) => (
                  <option key={ch.channel_code} value={ch.channel_code}>{ch.channel_name}</option>
                ))}
              </select>
            </div>
            <div className="border rounded-lg overflow-auto flex-1 min-h-[200px] max-h-[320px]">
              {claimOrdersLoading || claimSearchLoading ? (
                <div className="p-4 text-gray-500">กำลังโหลด...</div>
              ) : (
                <table className="w-full text-sm">
                  <thead className="bg-gray-100 sticky top-0">
                    <tr>
                      <th className="text-left p-2 w-10"></th>
                      <th className="text-left p-2">เลขบิล / REQ</th>
                      <th className="text-left p-2">เลขคำสั่งซื้อ</th>
                      <th className="text-left p-2">ชื่อลูกค้า</th>
                      <th className="text-left p-2">ช่องทาง</th>
                      <th className="text-left p-2">สถานะ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {claimOrderCandidates
                      .filter((o) => {
                        const search = claimFilterSearch.trim().toLowerCase()
                        const ch = claimFilterChannel.trim()
                        if (ch && o.channel_code !== ch) return false
                        if (!search) return true
                        const bill = (o.bill_no || '').toLowerCase()
                        const name = (o.customer_name || '').toLowerCase()
                        const orderNo = (o.channel_order_no || '').toLowerCase()
                        const expressReceipt = (o.express_receipt_number || '').toLowerCase()
                        const reqBill = (claimRefMetaByOrderId[o.id]?.latestReqBillNo || '').toLowerCase()
                        return (
                          bill.includes(search) ||
                          name.includes(search) ||
                          orderNo.includes(search) ||
                          expressReceipt.includes(search) ||
                          (reqBill && reqBill.includes(search))
                        )
                      })
                      .map((o) => {
                        const crm = claimRefMetaByOrderId[o.id]
                        const hasDraft = !!crm?.hasDraft
                        const blocked = !!crm?.hasPending || hasDraft
                        const reqBill = crm?.latestReqBillNo || null
                        const displayBill = reqBill || o.bill_no || '–'
                        return (
                          <tr
                            key={o.id}
                            className={`border-t ${blocked ? 'opacity-65 cursor-not-allowed bg-gray-50/80' : 'cursor-pointer hover:bg-gray-50'} ${selectedClaimRefOrder?.id === o.id ? 'bg-blue-50' : ''}`}
                            onClick={() => {
                              if (blocked) return
                              setSelectedClaimRefOrder(selectedClaimRefOrder?.id === o.id ? null : o)
                            }}
                          >
                            <td className="p-2">
                              <input
                                type="radio"
                                disabled={blocked}
                                checked={selectedClaimRefOrder?.id === o.id}
                                onChange={() => {
                                  if (blocked) return
                                  setSelectedClaimRefOrder(selectedClaimRefOrder?.id === o.id ? null : o)
                                }}
                              />
                            </td>
                            <td className="p-2">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-medium text-gray-900">{displayBill}</span>
                                {hasDraft && (
                                  <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-yellow-100 text-yellow-800 border border-yellow-300">
                                    ร่าง
                                  </span>
                                )}
                              </div>
                              {reqBill && (
                                <div className="text-xs text-gray-500 mt-0.5">อ้างอิงบิลจัดส่ง {o.bill_no}</div>
                              )}
                              {crm?.hasPending && (
                                <div className="text-xs text-amber-800 mt-0.5">รออนุมัติ</div>
                              )}
                              {reqBill && !blocked && (
                                <div className="text-xs text-blue-800 mt-0.5">เคลมซ้ำ</div>
                              )}
                            </td>
                            <td className="p-2 font-mono text-gray-700">{o.channel_order_no || '-'}</td>
                            <td className="p-2">{o.customer_name || '-'}</td>
                            <td className="p-2">{channels.find((c) => c.channel_code === o.channel_code)?.channel_name ?? o.channel_code}</td>
                            <td className="p-2">{o.status}</td>
                          </tr>
                        )
                      })}
                  </tbody>
                </table>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => selectedClaimRefOrder && setClaimStep(2)}
                disabled={!selectedClaimRefOrder}
                className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                ถัดไป
              </button>
            </div>
          </>
        )}
        {claimStep === 2 && (
          <>
            <p className="text-sm text-gray-600 mb-2">#2 หัวข้อการเคลม (claim_type)</p>
            {selectedClaimRefOrder && (
              <div className="text-sm text-gray-700 mb-3 space-y-1">
                <p>
                  บิลอ้างอิง (จัดส่งแล้ว): <strong className="font-mono">{selectedClaimRefOrder.bill_no}</strong>
                </p>
                {claimRefMetaByOrderId[selectedClaimRefOrder.id]?.latestReqBillNo && (
                  <p className="text-blue-900">
                    เคลมซ้ำ — บิล REQ ล่าสุด:{' '}
                    <strong className="font-mono">
                      {claimRefMetaByOrderId[selectedClaimRefOrder.id]!.latestReqBillNo}
                    </strong>
                  </p>
                )}
              </div>
            )}
            <select
              value={selectedClaimType}
              onChange={(e) => setSelectedClaimType(e.target.value)}
              className="w-full px-3 py-2 border rounded-lg mb-3"
            >
              <option value="">-- เลือกหัวข้อการเคลม --</option>
              {claimTypes.map((ct) => (
                <option key={ct.code} value={ct.code}>{ct.name}</option>
              ))}
            </select>
            <div className="mb-3">
              <label className="block text-sm font-medium text-gray-700 mb-1">ลิงก์หลักฐาน (URL)</label>
              <input
                type="text"
                value={claimSupportingUrl}
                onChange={(e) => setClaimSupportingUrl(e.target.value)}
                className="w-full px-3 py-2 border rounded-lg text-sm"
                placeholder="เช่น https://... (ไม่บังคับ)"
              />
            </div>
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-700 mb-1">
                คำอธิบายการเคลม <span className="text-red-600">*</span>
              </label>
              <textarea
                value={claimDescription}
                onChange={(e) => setClaimDescription(e.target.value)}
                rows={8}
                maxLength={4000}
                className="w-full px-3 py-2 border rounded-lg text-sm resize-y min-h-[180px]"
                placeholder="อธิบายรายละเอียดการเคลม..."
              />
              <p className="text-xs text-gray-500 mt-1">{claimDescription.length}/4000</p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setClaimStep(1)}
                className="px-4 py-2 border rounded-lg hover:bg-gray-100"
              >
                ย้อนกลับ
              </button>
              <button
                type="button"
                onClick={() => void loadClaimDraftAndGoStep3()}
                disabled={!selectedClaimType.trim() || claimDraftLoading || !claimDescription.trim()}
                className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {claimDraftLoading ? 'กำลังโหลดรายการ...' : 'ถัดไป — แก้รายการเคลม'}
              </button>
            </div>
          </>
        )}
        {claimStep === 3 && selectedClaimRefOrder && (
          <>
            <p className="text-sm text-gray-600 mb-2">#3 รายการที่ต้องการเคลม (แก้จำนวน / ราคา / สินค้า / ข้อมูลผลิต) — ดึงข้อมูลจากบิลเก่ามาให้แล้ว แก้ไขได้ทุกช่อง</p>
            <p className="text-sm text-gray-700 mb-2">
              บิลอ้างอิง (จัดส่งแล้ว): <strong className="font-mono">{selectedClaimRefOrder.bill_no}</strong>
              {claimRefMetaByOrderId[selectedClaimRefOrder.id]?.latestReqBillNo && (
                <>
                  {' · '}
                  REQ ล่าสุด:{' '}
                  <strong className="font-mono">
                    {claimRefMetaByOrderId[selectedClaimRefOrder.id]!.latestReqBillNo}
                  </strong>
                </>
              )}
              {' · '}
              หัวข้อ: <strong>{claimTypes.find((c) => c.code === selectedClaimType)?.name ?? selectedClaimType}</strong>
            </p>
            {claimDescription.trim() && (
              <p className="text-sm text-gray-600 mb-2 whitespace-pre-wrap">
                คำอธิบาย: <span className="text-gray-900">{claimDescription.trim()}</span>
              </p>
            )}
            {claimSupportingUrl.trim() && (
              <p className="text-sm text-blue-600 mb-2">
                ลิงก์หลักฐาน:{' '}
                <span className="break-all">{normalizeClaimSupportingUrl(claimSupportingUrl) || claimSupportingUrl.trim()}</span>
              </p>
            )}
            <div className="border rounded-lg overflow-auto max-h-[340px] mb-3">
              <table className="w-full text-xs sm:text-sm">
                <thead className="bg-gray-100 sticky top-0">
                  <tr>
                    <th className="text-left p-2 min-w-[140px]">สินค้า</th>
                    <th className="text-left p-2 min-w-[90px]">สีหมึก</th>
                    <th className="text-left p-2 min-w-[100px]">ลาย</th>
                    <th className="text-left p-2 min-w-[100px]">เส้น</th>
                    <th className="text-left p-2 min-w-[80px]">ฟอนต์</th>
                    <th className="text-left p-2 min-w-[100px]">บรรทัด 1</th>
                    <th className="text-left p-2 min-w-[100px]">บรรทัด 2</th>
                    <th className="text-left p-2 min-w-[100px]">บรรทัด 3</th>
                    <th className="text-right p-2 w-16">จำนวน</th>
                    <th className="text-right p-2 w-20">ราคา/หน่วย</th>
                    <th className="text-left p-2 min-w-[160px]">หมายเหตุ</th>
                    <th className="w-10" />
                  </tr>
                </thead>
                <tbody>
                  {claimDraftItems.map((row, idx) => (
                    <tr key={row.key} className="border-t">
                      <td className="p-1">
                        <input
                          list="claim-product-datalist"
                          value={row.product_name}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, product_name: v, product_id: null } : r)),
                            )
                          }}
                          onBlur={() => {
                            const ch = selectedClaimRefOrder.channel_code
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => {
                                if (i !== idx) return r
                                const match = findMatchedProduct(r.product_name)
                                const fromMap = match?.id ? productChannelPriceMap[String(match.id)] : undefined
                                if (!match) return r
                                const manual = CHANNELS_MANUAL_PRICE.includes(ch)
                                const nextPrice =
                                  manual && fromMap != null && Number.isFinite(fromMap)
                                    ? fromMap
                                    : !manual && fromMap != null && Number.isFinite(fromMap)
                                      ? fromMap
                                      : r.unit_price
                                return {
                                  ...r,
                                  product_id: match.id,
                                  product_name: match.product_name,
                                  unit_price: nextPrice,
                                }
                              }),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          list="claim-ink-datalist"
                          value={row.ink_color ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, ink_color: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          list="claim-pattern-datalist"
                          value={row.cartoon_pattern ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, cartoon_pattern: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          value={row.line_pattern ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, line_pattern: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          list="claim-font-datalist"
                          value={row.font ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, font: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          value={row.line_1 ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, line_1: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          value={row.line_2 ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, line_2: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          value={row.line_3 ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, line_3: v.trim() ? v : null } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          type="number"
                          min={1}
                          value={row.quantity}
                          onChange={(e) => {
                            const q = parseInt(e.target.value, 10)
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, quantity: Number.isFinite(q) ? q : 1 } : r)),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded text-right"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={row.unit_price}
                          onChange={(e) => {
                            const v = parseFloat(e.target.value)
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) =>
                                i === idx ? { ...r, unit_price: Number.isFinite(v) ? v : 0, is_free: false } : r,
                              ),
                            )
                          }}
                          className="w-full px-2 py-1 border rounded text-right"
                        />
                      </td>
                      <td className="p-1">
                        <input
                          type="text"
                          value={row.notes ?? ''}
                          onChange={(e) => {
                            const v = e.target.value
                            setClaimDraftItems((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, notes: v.trim() ? v : null } : r)),
                            )
                          }}
                          placeholder="หมายเหตุ"
                          className="w-full px-2 py-1 border rounded"
                        />
                      </td>
                      <td className="p-1">
                        <button
                          type="button"
                          className="text-red-600 text-xs hover:underline"
                          onClick={() => setClaimDraftItems((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          ลบ
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <datalist id="claim-product-datalist">
              {products
                .filter((pr) => isProductCategoryActiveForOrder(pr))
                .map((pr) => (
                  <option key={pr.id} value={pr.product_name} />
                ))}
            </datalist>
            <datalist id="claim-ink-datalist">
              {inkTypes.map((ink) => (
                <option key={ink.id} value={ink.ink_name} />
              ))}
            </datalist>
            <datalist id="claim-pattern-datalist">
              {cartoonPatterns.map((cp) => (
                <option key={cp.id} value={cp.pattern_name} />
              ))}
            </datalist>
            <datalist id="claim-font-datalist">
              {fonts.map((f) => (
                <option key={f.font_code} value={f.font_name} />
              ))}
            </datalist>
            <button
              type="button"
              onClick={() => {
                const last = claimDraftItems[claimDraftItems.length - 1]
                const row: ClaimDraftRow = {
                  key: `new-${Date.now()}`,
                  product_id: last?.product_id ?? null,
                  product_name: last?.product_name ?? '',
                  quantity: 1,
                  unit_price: last?.unit_price ?? 0,
                  ink_color: null,
                  product_type: 'ชั้น1',
                  cartoon_pattern: null,
                  line_pattern: null,
                  font: null,
                  line_1: null,
                  line_2: null,
                  line_3: null,
                  no_name_line: false,
                  is_free: false,
                  notes: null,
                  file_attachment: null,
                  attachment_name: null,
                }
                setClaimDraftItems((prev) => [...prev, row])
              }}
              className="mb-3 text-sm text-blue-600 hover:underline"
            >
              + เพิ่มรายการ
            </button>
            {(() => {
              const claimItemsTotal = claimDraftItems.reduce(
                (s, r) => s + (r.is_free ? 0 : (Number(r.quantity) || 0) * (Number(r.unit_price) || 0)),
                0,
              )
              // บิลเคลมเป็นบิลใหม่: ใช้เฉพาะยอดรายการเคลมและค่าขนส่ง
              // ไม่สืบทอดส่วนลดจากบิลอ้างอิง เพื่อให้ Preview ตรงกับข้อมูลที่บันทึกจริง
              const claimNet = claimItemsTotal + (Number(claimShippingCost) || 0)
              const fmt = (n: number) => n.toLocaleString('th-TH', { minimumFractionDigits: 2 })
              return (
                <div className="flex justify-end mb-3">
                  <div className="w-full sm:w-80 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm space-y-1.5">
                    <div className="flex items-center justify-between text-gray-500">
                      <span>ยอดรวมบิลเก่า</span>
                      <span className="tabular-nums">{fmt(Number(selectedClaimRefOrder.total_amount || 0))}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span>ยอดรวมบิลเคลม</span>
                      <strong className="tabular-nums">{fmt(claimItemsTotal)}</strong>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span>ค่าขนส่ง</span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={claimShippingCost}
                        onChange={(e) => {
                          const v = parseFloat(e.target.value)
                          setClaimShippingCost(Number.isFinite(v) && v >= 0 ? v : 0)
                        }}
                        className="w-24 px-2 py-1 border rounded text-right tabular-nums"
                      />
                    </div>
                    <div className="flex items-center justify-between border-t border-gray-300 pt-1.5">
                      <span className="font-semibold">ยอดสุทธิเสนอ</span>
                      <strong className="text-base tabular-nums">{fmt(claimNet)}</strong>
                    </div>
                  </div>
                </div>
              )
            })()}
            <div className="flex justify-end gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => setClaimStep(2)}
                className="px-4 py-2 border rounded-lg hover:bg-gray-100"
              >
                ย้อนกลับ
              </button>
              <button
                type="button"
                onClick={() => void handleClaimSaveDraft()}
                disabled={!selectedClaimType.trim() || claimDraftSaving || claimConfirmSubmitting}
                title="บันทึกความคืบหน้าไว้เป็นร่าง (ยังไม่ส่งอนุมัติ) — กลับมาแก้ต่อได้ที่แท็บบันทึกร่าง(เคลม)"
                className="px-4 py-2 border border-indigo-300 text-indigo-700 rounded-lg hover:bg-indigo-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {claimDraftSaving ? 'กำลังบันทึก...' : 'บันทึกร่าง(เคลม)'}
              </button>
              <button
                type="button"
                onClick={() => void handleClaimSubmitForApproval()}
                disabled={
                  !claimDraftIsValid(claimDraftItems) ||
                  !selectedClaimType.trim() ||
                  !claimDescription.trim() ||
                  claimConfirmSubmitting ||
                  claimDraftSaving
                }
                className="px-4 py-2 bg-amber-500 text-white rounded-lg hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {claimConfirmSubmitting ? 'กำลังส่ง...' : 'ส่งอนุมัติเคลม'}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>

    <Modal
      open={productSelectAlertOpen}
      onClose={() => setProductSelectAlertOpen(false)}
      contentClassName="max-w-md"
      closeOnBackdropClick
    >
      <div className="p-5">
        <p className="text-gray-800 whitespace-pre-line">
          กรุณาเลือกสินค้าจากรายการที่สร้างไว้
          {'\n'}(กรุณาเลือกสินค้าจาก dropdown)
        </p>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={() => setProductSelectAlertOpen(false)}
            className="px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700"
          >
            ตกลง
          </button>
        </div>
      </div>
    </Modal>
    </>
  )
})

export default OrderForm
