import { normalizeServer } from '../api/emby'

/** 用户自定义播放线路(存 localStorage,退出/切换账号后仍保留) */
export interface RouteEntry {
  id: string
  name: string
  url: string
}

// 统一存到一个全局 key,不绑定当前登录账号;旧版本按账号存的 key 自动迁移
const ROUTES_KEY = 'ewp/routes'
const legacyKey = (uid: string) => `ewp/routes/${uid}`

/** 线路名称最多 4 个字符(中文/emoji 按字符数算) */
export const ROUTE_NAME_MAX = 4

export function clampRouteName(name: string): string {
  return Array.from((name ?? '').trim()).slice(0, ROUTE_NAME_MAX).join('')
}

export function parseRoutes(raw: string): RouteEntry[] {
  try {
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    return arr
      .filter((r): r is RouteEntry => Boolean(r && typeof (r as RouteEntry).url === 'string' && typeof (r as RouteEntry).name === 'string'))
      .map((r) => ({ id: r.id || crypto.randomUUID(), name: clampRouteName(r.name) || '线路', url: normalizeServer(r.url) }))
  } catch {
    return []
  }
}

export function loadRoutes(uid: string): RouteEntry[] {
  try {
    const raw = localStorage.getItem(ROUTES_KEY)
    if (raw != null) return parseRoutes(raw)
    // 迁移旧版本按账号存的线路(ewp/routes/<uid>);扫描所有旧 key,避免换账号后找不到
    const legacyKeys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith('ewp/routes/')) legacyKeys.push(k)
    }
    // 当前账号的旧 key 优先
    if (uid) {
      const cur = legacyKey(uid)
      if (legacyKeys.includes(cur)) {
        legacyKeys.splice(legacyKeys.indexOf(cur), 1)
        legacyKeys.unshift(cur)
      }
    }
    const merged: RouteEntry[] = []
    const seen = new Set<string>()
    for (const k of legacyKeys) {
      const legacy = localStorage.getItem(k)
      if (legacy == null) continue
      for (const r of parseRoutes(legacy)) {
        const sig = `${r.url}|${r.name}`
        if (seen.has(sig)) continue
        seen.add(sig)
        merged.push(r)
      }
    }
    if (merged.length > 0) saveRoutes(uid, merged)
    return merged
  } catch {
    return []
  }
}

export function saveRoutes(_uid: string, routes: RouteEntry[]) {
  try {
    localStorage.setItem(ROUTES_KEY, JSON.stringify(routes))
  } catch {
    /* 存储满/隐私模式:忽略 */
  }
}

export function addRoute(uid: string, name: string, url: string): RouteEntry[] {
  const list = loadRoutes(uid)
  const entry: RouteEntry = { id: crypto.randomUUID(), name: clampRouteName(name) || '线路', url: normalizeServer(url) }
  const next = [...list, entry]
  saveRoutes(uid, next)
  return next
}

export function updateRoute(uid: string, id: string, name: string, url: string): RouteEntry[] {
  const next = loadRoutes(uid).map((r) =>
    r.id === id ? { ...r, name: clampRouteName(name) || '线路', url: normalizeServer(url) } : r,
  )
  saveRoutes(uid, next)
  return next
}

export function removeRoute(uid: string, id: string): RouteEntry[] {
  const next = loadRoutes(uid).filter((r) => r.id !== id)
  saveRoutes(uid, next)
  return next
}
