import { useEffect, useState } from 'react'
import { type AutomaticGiftRule, validateAutomaticGiftRules } from './automaticGiftRules'
import { supabase } from './supabase'

type AutomaticGiftSettings = { version: number; rules: AutomaticGiftRule[] }

export async function loadAutomaticGiftSettings(): Promise<AutomaticGiftSettings> {
  const { data, error } = await supabase.from('or_automatic_gift_settings').select('version, rules').eq('id', 1).single()
  if (error) throw error
  const settings = data as AutomaticGiftSettings
  const invalid = validateAutomaticGiftRules(settings.rules)
  if (invalid) throw new Error(invalid)
  return settings
}

export function useAutomaticGiftRules() {
  const [rules, setRules] = useState<AutomaticGiftRule[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    loadAutomaticGiftSettings()
      .then((settings) => { if (!cancelled) setRules(settings.rules) })
      .catch(() => { if (!cancelled) setError('โหลดการตั้งค่าของแถมอัตโนมัติไม่สำเร็จ กรุณาเปิดหน้าลงข้อมูลใหม่') })
    return () => { cancelled = true }
  }, [])

  return { rules, error }
}
