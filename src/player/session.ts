/**
 * 播放会话(uhd 式):详情页选好版本/线路后生成 UUID 会话,
 * 播放页按会话播放。存 sessionStorage,6 小时过期。
 */
export interface PlaySession {
  itemId: string
  /** direct=原画直连;transcode=服务器转码 */
  mode: 'direct' | 'transcode'
  /** 备用反代线路完整地址;不填走主站 */
  srv?: string
  /** 选中的线路名称(播放页右上角显示,最多 4 字) */
  routeName?: string
  /** 选定的媒体源(版本)Id;不填用 PlaybackInfo 默认 */
  msId?: string
  /** 选定的字幕轨(Emby MediaStream Index);不填按默认/中文/第一条自动选 */
  subIndex?: number
  created: number
}

const PREFIX = 'ewp/playsession:'
const LAST_ROUTE_KEY = 'ewp/lastRoute'
const TTL = 6 * 3600 * 1000

export interface SavedRoutePref {
  srv?: string
  routeName?: string
}

/** 记住用户最近一次选择的播放线路，供首页“继续观看”直点时沿用 */
export function saveLastRoute(pref: SavedRoutePref): void {
  try {
    if (pref.srv) localStorage.setItem(LAST_ROUTE_KEY, JSON.stringify({ srv: pref.srv, routeName: pref.routeName }))
    else localStorage.removeItem(LAST_ROUTE_KEY)
  } catch { /* ignore */ }
}

export function loadLastRoute(): SavedRoutePref | null {
  try {
    const raw = localStorage.getItem(LAST_ROUTE_KEY)
    if (!raw) return null
    const obj = JSON.parse(raw) as { srv?: unknown; routeName?: unknown }
    if (typeof obj?.srv !== 'string' || !obj.srv) return null
    return { srv: obj.srv, routeName: typeof obj.routeName === 'string' ? obj.routeName : undefined }
  } catch {
    return null
  }
}

export function createPlaySession(sess: Omit<PlaySession, 'created'>): string {
  // 顺手清理过期会话
  const now = Date.now()
  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const k = sessionStorage.key(i)
    if (k?.startsWith(PREFIX)) {
      try {
        const v = JSON.parse(sessionStorage.getItem(k) ?? '{}') as PlaySession
        if (!v.created || now - v.created > TTL) sessionStorage.removeItem(k)
      } catch {
        sessionStorage.removeItem(k)
      }
    }
  }
  const id = crypto.randomUUID()
  sessionStorage.setItem(PREFIX + id, JSON.stringify({ ...sess, created: now }))
  return id
}

export function loadPlaySession(id: string): PlaySession | null {
  try {
    const raw = sessionStorage.getItem(PREFIX + id)
    if (!raw) return null
    const sess = JSON.parse(raw) as PlaySession
    if (!sess.created || Date.now() - sess.created > TTL) {
      sessionStorage.removeItem(PREFIX + id)
      return null
    }
    return sess
  } catch {
    return null
  }
}
