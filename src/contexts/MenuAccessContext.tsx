import { createContext, useContext, useState, useEffect, useCallback, ReactNode } from 'react'
import { supabase } from '../lib/supabase'
import { useAuthContext } from './AuthContext'
import { getMenuAccessCandidates, isDesktopDbManagedRole, isSuperadmin, normalizeRole } from '../config/accessPolicy'
import { wmsStoreBackupMenuDecision } from '../lib/wmsStoreBackup'

interface MenuAccessContextType {
  /** Raw map from DB. */
  menuAccess: Record<string, boolean> | null
  /** true while loading menu access from DB */
  menuAccessLoading: boolean
  /** Check if a menu key is accessible. */
  hasAccess: (menuKey: string) => boolean
  hasPlanAccess: (menuKey: string) => boolean
  /** Force reload from DB (e.g. after saving role settings) */
  refreshMenuAccess: () => void
  /** Active temporary Store assignment for capabilities beyond menu access. */
  isWmsStoreBackup: boolean
}

const MenuAccessContext = createContext<MenuAccessContextType | undefined>(undefined)

function menuAccessFromMap(map: Record<string, boolean> | null, menuKey: string): boolean {
  const key = map && getMenuAccessCandidates(menuKey).find((candidate) => candidate in map)
  return !!key && map?.[key] === true
}

export function MenuAccessProvider({ children }: { children: ReactNode }) {
  const { user } = useAuthContext()
  const [accessMap, setAccessMap] = useState<Record<string, boolean> | null>(null)
  const [productionAccessMap, setProductionAccessMap] = useState<Record<string, boolean> | null>(null)
  const role = normalizeRole(user?.role)
  const usesProductionPlanMenus = role === 'packing_staff' || role === 'qc_staff'
  const [isWmsStoreBackup, setIsWmsStoreBackup] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const userAccessKey = `${user?.id || ''}:${user?.role || ''}`
  const [prevUserAccessKey, setPrevUserAccessKey] = useState(userAccessKey)

  // Synchronously reset loaded state when role changes so consumers
  // (SmartRedirect, ProtectedRoute) never see stale menuAccess data.
  if (prevUserAccessKey !== userAccessKey) {
    setPrevUserAccessKey(userAccessKey)
    setLoaded(false)
    setAccessMap(null)
    setProductionAccessMap(null)
    setIsWmsStoreBackup(false)
  }

  const fetchAndApply = useCallback(async (showLoading: boolean) => {
    if (!user?.role) {
      setAccessMap(null)
      setIsWmsStoreBackup(false)
      setLoaded(true)
      return
    }
    if (isSuperadmin(user.role)) {
      setAccessMap(null)
      setIsWmsStoreBackup(false)
      setLoaded(true)
      return
    }
    if (!isDesktopDbManagedRole(user.role)) {
      setAccessMap(null)
      setIsWmsStoreBackup(false)
      setLoaded(true)
      return
    }
    if (showLoading) setLoaded(false)
    try {
      const [menuResult, backupResult] = await Promise.all([
        supabase
          .from('st_user_menus')
          .select('role, menu_key, has_access')
          .in('role', usesProductionPlanMenus ? [role, 'production'] : [role]),
        supabase.rpc('is_current_wms_store_backup'),
      ])
      const { data, error } = menuResult
      if (backupResult.error) {
        console.error('WMS Store backup access load error:', backupResult.error)
        setIsWmsStoreBackup(false)
      } else {
        setIsWmsStoreBackup(backupResult.data === true)
      }
      if (error) {
        console.error('MenuAccess load error:', error)
        if (showLoading) setLoaded(true)
        return
      }
      const map: Record<string, boolean> = {}
      const productionMap: Record<string, boolean> = {}
      for (const row of data ?? []) {
        if (row.role === role) map[row.menu_key] = row.has_access
        else if (row.role === 'production') productionMap[row.menu_key] = row.has_access
      }
      setAccessMap(map)
      setProductionAccessMap(productionMap)
    } catch (e) {
      console.error('MenuAccess load error:', e)
    } finally {
      setLoaded(true)
    }
  }, [user?.id, user?.role, role, usesProductionPlanMenus])

  useEffect(() => {
    fetchAndApply(true)
  }, [fetchAndApply])

  const refreshMenuAccess = useCallback(() => fetchAndApply(false), [fetchAndApply])

  useEffect(() => {
    if (!user?.role) return
    if (isSuperadmin(user.role)) return
    if (!isDesktopDbManagedRole(user.role)) return
    const channel = supabase
      .channel(`menu-access-${role}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'st_user_menus', filter: `role=eq.${role}` },
        () => {
          fetchAndApply(false)
        },
      )
    if (usesProductionPlanMenus) {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'st_user_menus', filter: 'role=eq.production' },
        () => { void fetchAndApply(false) },
      )
    }
    channel.subscribe()
    return () => {
      supabase.removeChannel(channel)
    }
  }, [user?.role, role, usesProductionPlanMenus, fetchAndApply])

  // สิทธิ์มีวันเริ่ม/หมดอายุ จึงตรวจซ้ำแม้ไม่มีการแก้แถวในฐานข้อมูล
  useEffect(() => {
    if (!user?.id || isSuperadmin(user.role)) return
    const timer = window.setInterval(() => fetchAndApply(false), 60_000)
    const channel = supabase
      .channel(`wms-store-backup-${user.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'wms_store_backup_assignments', filter: `user_id=eq.${user.id}` },
        () => fetchAndApply(false),
      )
      .subscribe()
    return () => {
      window.clearInterval(timer)
      supabase.removeChannel(channel)
    }
  }, [user?.id, user?.role, fetchAndApply])

  const hasAccess = useCallback(
    (menuKey: string): boolean => {
      if (isSuperadmin(user?.role)) return true
      if (!isDesktopDbManagedRole(user?.role)) return false
      if (isWmsStoreBackup) {
        const backupDecision = wmsStoreBackupMenuDecision(menuKey)
        if (backupDecision !== null) return backupDecision
      }
      const map = menuKey === 'plan' && usesProductionPlanMenus ? productionAccessMap : accessMap
      return menuAccessFromMap(map, menuKey)
    },
    [accessMap, productionAccessMap, usesProductionPlanMenus, isWmsStoreBackup, user?.role],
  )

  const hasPlanAccess = useCallback(
    (menuKey: string) => usesProductionPlanMenus ? menuAccessFromMap(productionAccessMap, menuKey) : hasAccess(menuKey),
    [usesProductionPlanMenus, productionAccessMap, hasAccess],
  )

  return (
    <MenuAccessContext.Provider value={{ menuAccess: accessMap, menuAccessLoading: !loaded, hasAccess, hasPlanAccess, refreshMenuAccess, isWmsStoreBackup }}>
      {children}
    </MenuAccessContext.Provider>
  )
}

export function useMenuAccess() {
  const context = useContext(MenuAccessContext)
  if (context === undefined) {
    throw new Error('useMenuAccess must be used within a MenuAccessProvider')
  }
  return context
}
