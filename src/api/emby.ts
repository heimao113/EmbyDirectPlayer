import type { AuthResult, BaseItem, PlaybackInfoResponse, QueryParams } from './types'

export type ServerType = 'emby' | 'jellyfin'

export interface AuthInfo {
  server: string // 形如 http://192.168.1.10:8096,不带 /emby 后缀
  serverType?: ServerType // 默认 emby；自动探测 Jellyfin 时为 jellyfin
  token: string
  userId: string
  userName: string
  deviceId: string
  /** 是否管理员(登录时从 User.Policy.IsAdministrator 取;老会话可能缺省) */
  isAdmin?: boolean
}

const AUTH_KEY = 'emby-web-player/auth'
const DEVICE_KEY = 'emby-web-player/deviceId'

export function loadAuth(): AuthInfo | null {
  try {
    const raw = localStorage.getItem(AUTH_KEY)
    return raw ? (JSON.parse(raw) as AuthInfo) : null
  } catch {
    return null
  }
}

export function saveAuth(info: AuthInfo | null) {
  if (info) localStorage.setItem(AUTH_KEY, JSON.stringify(info))
  else localStorage.removeItem(AUTH_KEY)
}

function getOrCreateDeviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(DEVICE_KEY, id)
  }
  return id
}

/** 用户输入的服务器地址做归一化:去尾部斜杠和已有的 /emby 后缀;无协议时默认 HTTPS */
export function normalizeServer(input: string): string {
  let s = input.trim().replace(/\/+$/, '')
  if (/\/emby$/i.test(s)) s = s.slice(0, -5)
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  return s
}

/**
 * 去掉媒体 URL 查询参数里的 api_key / ApiKey / token。
 * Emby 的 DirectStreamUrl / TranscodingUrl 会自带 api_key,前端统一剥离后
 * 改由 AVPlayer.load() 的 Authorization 头鉴权,避免 token 进入访问日志/截图。
 */
export function stripApiKeyFromUrl(raw: string): string {
  if (!raw) return raw
  try {
    const isAbs = /^https?:\/\//i.test(raw)
    const u = new URL(raw, 'http://localhost')
    let changed = false
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^(api_?key|token)$/i.test(k)) {
        u.searchParams.delete(k)
        changed = true
      }
    }
    if (!changed) return raw
    return isAbs ? u.toString() : `${u.pathname}${u.search}${u.hash}`
  } catch {
    return raw
  }
}


/** 拼接地址 + 可选端口，并归一化(去尾部斜杠和 /emby 后缀;无协议时默认 HTTPS) */
export function buildServerUrl(hostInput: string, portInput = ''): string {
  let s = hostInput.trim()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  const p = portInput.trim().replace(/^:+/, '')
  try {
    const u = new URL(s)
    if (p && /^\d+$/.test(p)) u.port = p
    s = u.toString()
  } catch {
    if (p && /^\d+$/.test(p) && !/:\d+(\/|$)/.test(s)) s = `${s}:${p}`
  }
  return normalizeServer(s)
}

/** 从完整服务器地址拆出不含端口的地址与独立端口（供登录页回填） */
export function splitServerAndPort(rawUrl: string): { host: string; port: string } {
  const s = rawUrl.trim()
  if (!s) return { host: '', port: '' }
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s)
    const port = u.port
    u.port = ''
    return { host: normalizeServer(u.toString()), port }
  } catch {
    return { host: s, port: '' }
  }
}

/** 探测服务器类型(Emby 或 Jellyfin)与公开信息 */
export async function probeServerInfo(serverRaw: string): Promise<{
  server: string
  serverType: ServerType
  serverName: string
  version: string
}> {
  const server = normalizeServer(serverRaw)
  // 先探 Emby (/emby/System/Info/Public)，失败或非 JSON 再探 Jellyfin (/System/Info/Public)
  const tryEndpoint = async (path: string, fallbackType: ServerType) => {
    const res = await fetch(`${server}${path}`, { cache: 'no-store' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const info = (await res.json()) as { ServerName?: string; Version?: string; ProductName?: string }
    const product = (info.ProductName ?? '').toLowerCase()
    const detected: ServerType = product.includes('jellyfin')
      ? 'jellyfin'
      : product.includes('emby')
        ? 'emby'
        : fallbackType
    return {
      server,
      serverType: detected,
      serverName: info.ServerName || 'Media Server',
      version: info.Version || '',
    }
  }
  try {
    return await tryEndpoint('/emby/System/Info/Public', 'emby')
  } catch {
    return await tryEndpoint('/System/Info/Public', 'jellyfin')
  }
}

export class EmbyApi {
  constructor(
    private getAuth: () => AuthInfo | null,
    private onUnauthorized: () => void,
  ) {}

  /** 克隆一个把服务器基址换成备用线路的实例(共用同一份登录态) */
  withServer(server: string): EmbyApi {
    return new EmbyApi(
      () => {
        const a = this.getAuth()
        return a ? { ...a, server: normalizeServer(server) } : a
      },
      this.onUnauthorized,
    )
  }

  private mustAuth(): AuthInfo {
    const a = this.getAuth()
    if (!a) throw new Error('未登录')
    return a
  }

  private authHeader(token?: string): string {
    const a = this.getAuth()
    const deviceId = a?.deviceId ?? getOrCreateDeviceId()
    const tokenPart = token ?? a?.token ?? ''
    return (
      `MediaBrowser Client="Emby Web Player", Device="Web", DeviceId="${deviceId}", ` +
      `Version="0.1.0"${tokenPart ? `, Token="${tokenPart}"` : ''}`
    )
  }

  /** 拼接带鉴权的接口 URL(图片等公开资源也可用); Jellyfin 自动去掉 /emby 前缀 */
  url(path: string, params?: QueryParams): string {
    const auth = this.mustAuth()
    const base = auth.server
    let normalizedPath = path.startsWith('/') ? path : '/' + path
    if (auth.serverType === 'jellyfin' && normalizedPath.startsWith('/emby/')) {
      normalizedPath = normalizedPath.slice(5)
    }
    const u = new URL(base + normalizedPath)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v))
      }
    }
    return u.toString()
  }

  private async request<T>(
    path: string,
    opts: { method?: string; params?: QueryParams; body?: unknown; keepalive?: boolean } = {},
  ): Promise<T> {
    const auth = this.mustAuth()
    const res = await fetch(this.url(path, opts.params), {
      keepalive: opts.keepalive,
      method: opts.method ?? 'GET',
      // 禁用浏览器 HTTP 缓存，避免首页/媒体库列表刷新时拿到旧的 JSON 缓存
      cache: 'no-store',
      // 标准 Authorization 头(内嵌 Token):几乎总在第三方反代的 CORS 白名单里,
      // X-Emby-Token/X-Emby-Authorization 常被拒(预检拦截)
      headers: {
        Authorization: this.authHeader(),
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
    if (res.status === 401) {
      this.onUnauthorized()
      throw new Error('登录已过期,请重新登录')
    }
    if (!res.ok) throw new Error(`请求失败 ${res.status}: ${res.statusText}`)
    const ct = res.headers.get('content-type') ?? ''
    return (ct.includes('json') ? await res.json() : await res.text()) as T
  }

  // ---------- 登录 / 会话 ----------

  async login(serverRaw: string, username: string, password: string, totp = ''): Promise<AuthInfo> {
    // 2FA 插件惯例:动态验证码以冒号拼接在密码后
    const pw = totp ? `${password}:${totp}` : password
    const server = normalizeServer(serverRaw)
    const deviceId = getOrCreateDeviceId()

    // 自动探测服务器类型(Emby 优先，失败自动探测 Jellyfin)
    let serverType: ServerType = 'emby'
    try {
      const probed = await probeServerInfo(server)
      serverType = probed.serverType
    } catch {
      /* 某些服务器禁用 Public 接口时默认按 Emby 尝试，404 时再自动回退 Jellyfin */
    }

    const doAuth = (type: ServerType) => {
      const endpoint = type === 'jellyfin' ? '/Users/AuthenticateByName' : '/emby/Users/AuthenticateByName'
      return fetch(`${server}${endpoint}`, {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          // 登录请求还没有 token,只带客户端声明
          Authorization: this.authHeader(undefined),
        },
        body: JSON.stringify({ Username: username, Pw: pw }),
      })
    }

    let res: Response
    try {
      res = await doAuth(serverType)
      if (res.status === 404 && serverType === 'emby') {
        const jfRes = await doAuth('jellyfin')
        if (jfRes.ok || jfRes.status === 401) {
          res = jfRes
          serverType = 'jellyfin'
        }
      }
    } catch {
      throw new Error('无法连接到服务器,请检查地址和端口是否正确、服务是否在线')
    }
    if (!res.ok) {
      if (res.status === 401) throw new Error('用户名或密码错误')
      throw new Error(`登录失败 ${res.status}: ${res.statusText}(请检查服务器地址或端口)`)
    }
    const data = (await res.json()) as AuthResult
    const policy = data.User.Policy as { IsAdministrator?: boolean } | undefined
    return {
      server,
      serverType,
      token: data.AccessToken,
      userId: data.User.Id,
      userName: data.User.Name,
      deviceId,
      isAdmin: Boolean(policy?.IsAdministrator),
    }
  }

  /** 读取用户信息(含 Policy.IsAdministrator),用于老会话补判管理员身份 */
  async userInfo(userId: string): Promise<{ Policy?: { IsAdministrator?: boolean } }> {
    return this.request(`/emby/Users/${userId}`)
  }

  async logout() {
    try {
      await this.request('/emby/Sessions/Logout', { method: 'POST' })
    } catch {
      // 服务端登出失败无所谓,本地清掉即可
    }
  }

  // ---------- 媒体库浏览 ----------

  async views(): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Users/${uid}/Views`)
    return r.Items ?? []
  }

  async resumeItems(limit = 12): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    // 多拉一点用于前端去重（多库/多版本同集可能返回多条不同 Id 的记录），去重后再截断到 limit
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Users/${uid}/Items/Resume`, {
      params: { Limit: Math.max(limit * 2, 24), MediaTypes: 'Video', Fields: 'PrimaryImageAspectRatio,BasicSyncInfo' },
    })
    const raw = r.Items ?? []
    const seen = new Set<string>()
    const deduped: BaseItem[] = []
    for (const it of raw) {
      const key =
        it.Type === 'Episode'
          ? `ep|${(it.SeriesName ?? '').trim().toLowerCase()}|${it.ParentIndexNumber ?? ''}|${it.IndexNumber ?? ''}|${(it.Name ?? '').trim().toLowerCase()}`
          : `mv|${(it.Name ?? '').trim().toLowerCase()}|${it.ProductionYear ?? ''}`
      if (seen.has(it.Id) || seen.has(key)) continue
      seen.add(it.Id)
      seen.add(key)
      deduped.push(it)
      if (deduped.length >= limit) break
    }
    return deduped
  }

  async latestItems(limit = 18): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    return this.request<BaseItem[]>(`/emby/Users/${uid}/Items/Latest`, {
      // 剧集/电影两级:按分集展示会一剧刷屏,且分集缩略图是 16:9 不适配海报框
      params: { Limit: limit, IncludeItemTypes: 'Series,Movie', Fields: 'PrimaryImageAspectRatio', ImageTypeLimit: 1 },
    })
  }

  async libraryItems(
    parentId: string,
    startIndex: number,
    limit: number,
    searchTerm?: string,
    sort: 'latest' | 'name' | 'random' = 'latest',
  ): Promise<{ Items: BaseItem[]; TotalRecordCount: number }> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[]; TotalRecordCount: number }>(
      `/emby/Users/${uid}/Items`,
      {
        params: {
          // 搜索时不带 ParentId(从全库找),浏览时限定在当前库
          ParentId: searchTerm ? undefined : parentId,
          // 搜索只出剧集/电影两级,分集进详情页里选(全库搜分集会刷屏)
          // 浏览/搜索都只出剧集和电影两级:分集平铺会把整个库拆成文件名卡片
          IncludeItemTypes: 'Movie,Series',
          Recursive: true,
          SearchTerm: searchTerm,
          // 库浏览默认"最新更新/入库优先":
          // 对连载剧集(Series),新集入库不会改变 Series 本身的 DateCreated,
          // 必须用 DateLastContentAdded(子集最新入库时间)优先排序,再用 DateCreated 兜底。
          SortBy: sort === 'latest' ? 'DateLastContentAdded,DateCreated' : sort === 'random' ? 'Random' : 'SortName',
          SortOrder: sort === 'latest' ? 'Descending' : 'Ascending',
          Fields: 'PrimaryImageAspectRatio,ProductionYear,Overview',
          StartIndex: startIndex,
          Limit: limit,
          ImageTypeLimit: 1,
        },
      },
    )
    // Emby 搜索接口的 TotalRecordCount 会返回 0,兜底为当前页长度
    return { ...r, TotalRecordCount: r.TotalRecordCount || r.Items?.length || 0 }
  }

  /** 收藏夹(电影+剧集) */
  async favoriteItems(): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Users/${uid}/Items`, {
      params: {
        Filters: 'Favorites',
        IncludeItemTypes: 'Movie,Series',
        Recursive: true,
        Fields: 'PrimaryImageAspectRatio,ProductionYear',
        Limit: 200,
        ImageTypeLimit: 1,
      },
    })
    return r.Items ?? []
  }

  /** 切换收藏状态 */
  async setFavorite(itemId: string, fav: boolean): Promise<void> {
    const uid = this.mustAuth().userId
    await this.request(`/emby/Users/${uid}/Favorites/${itemId}`, {
      method: fav ? 'POST' : 'DELETE',
    })
  }

  /** 追新:最近入库的分集(按入库时间倒序) */
  async recentEpisodes(limit = 120): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Users/${uid}/Items`, {
      params: {
        IncludeItemTypes: 'Episode',
        Recursive: true,
        SortBy: 'DateCreated',
        SortOrder: 'Descending',
        Fields: 'PrimaryImageAspectRatio,ProductionYear',
        Limit: limit,
        ImageTypeLimit: 1,
      },
    })
    return r.Items ?? []
  }

  async item(id: string): Promise<BaseItem> {
    const uid = this.mustAuth().userId
    return this.request(`/emby/Users/${uid}/Items/${id}`, {
      params: { Fields: 'MediaSources,Genres,Overview,ProductionYear,OfficialRating,People,PremiereDate' },
    })
  }

  /** 相似推荐(详情页「更多推荐」):优先 Similar 接口,空结果时按同体裁兜底(排除自身) */
  async similar(itemId: string, genres?: string[], limit = 12): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Items/${itemId}/Similar`, {
      params: { UserId: uid, Limit: limit, Fields: 'PrimaryImageAspectRatio,ProductionYear,Genres', ImageTypeLimit: 1 },
    }).catch(() => ({ Items: [] as BaseItem[] }))
    let items = (r.Items ?? []).filter((x) => x.Id !== itemId)
    if (items.length === 0 && genres && genres.length > 0) {
      for (const g of genres.slice(0, 2)) {
        const res = await this.request<{ Items: BaseItem[] }>(`/emby/Users/${uid}/Items`, {
          params: {
            Recursive: true,
            IncludeItemTypes: 'Movie,Series',
            Genres: g,
            SortBy: 'Random',
            Limit: limit,
            Fields: 'PrimaryImageAspectRatio,ProductionYear,Genres',
            ImageTypeLimit: 1,
          },
        }).catch(() => ({ Items: [] as BaseItem[] }))
        items = (res.Items ?? []).filter((x) => x.Id !== itemId)
        if (items.length > 0) break
      }
    }
    return items.slice(0, limit)
  }

  async seasons(seriesId: string): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Shows/${seriesId}/Seasons`, {
      params: { UserId: uid, Fields: 'IndexNumber' },
    })
    return r.Items ?? []
  }

  /** 分集列表:Emby 4.9 的 /Shows/{id}/Episodes 要 SeriesId,SeasonId 用查询参数过滤(传 SeasonId 当路径段会 404) */
  async episodes(seriesId: string, seasonId?: string): Promise<BaseItem[]> {
    const uid = this.mustAuth().userId
    const r = await this.request<{ Items: BaseItem[] }>(`/emby/Shows/${seriesId}/Episodes`, {
      params: { UserId: uid, SeasonId: seasonId, Fields: 'PrimaryImageAspectRatio,Overview,PremiereDate' },
    })
    return r.Items ?? []
  }

  // ---------- 播放 ----------

  async playbackInfo(
    itemId: string,
    deviceProfile: unknown,
    startTimeTicks = 0,
    mediaSourceId?: string,
  ): Promise<PlaybackInfoResponse> {
    const uid = this.mustAuth().userId
    // 查询参数里的 MaxStreamingBitrate 优先级高于 DeviceProfile 内部值,需与当前 profile 对齐
    const profileMax = Number((deviceProfile as { MaxStreamingBitrate?: number } | null)?.MaxStreamingBitrate)
    const maxStreamingBitrate = Number.isFinite(profileMax) && profileMax > 0 ? profileMax : 140000000
    return this.request(`/emby/Items/${itemId}/PlaybackInfo`, {
      method: 'POST',
      params: {
        UserId: uid,
        StartTimeTicks: startTimeTicks,
        IsPlayback: true,
        AutoOpenLiveStream: true,
        MaxStreamingBitrate: maxStreamingBitrate,
        MediaSourceId: mediaSourceId,
      },
      body: {
        DeviceProfile: deviceProfile,
        // 严格零转码策略:只允许 Direct Play;关闭 Direct Stream/Remux 与服务器转码
        EnableDirectPlay: true,
        EnableDirectStream: false,
        EnableTranscoding: false,
      },
    })
  }

  /** 直连视频/字幕流 URL:不带 api_key,token 改由 load() 的 Authorization 头携带,避免泄露到日志/截图 */
  mediaUrl(path: string, params?: QueryParams): string {
    const a = this.mustAuth()
    let normalizedPath = path.startsWith('/') ? path : '/' + path
    if (a.serverType === 'jellyfin' && normalizedPath.startsWith('/emby/')) {
      normalizedPath = normalizedPath.slice(5)
    }
    const u = new URL(a.server + normalizedPath)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) u.searchParams.set(k, String(v))
      }
    }
    return u.toString()
  }

  /** 传给 libmedia AVPlayer.load({ http: { headers } }) 的鉴权头(直连流不再把 token 拼进 URL) */
  streamHeaders(): Record<string, string> {
    return { Authorization: this.authHeader() }
  }

  /** 带鉴权头抓取文本(字幕内容),避免 token 出现在 URL 里 */
  async fetchText(path: string, params?: QueryParams): Promise<string> {
    const res = await fetch(stripApiKeyFromUrl(this.url(path, params)), {
      headers: { Authorization: this.authHeader() },
    })
    if (!res.ok) throw new Error(`字幕加载失败 ${res.status}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    // BOM 优先:UTF-16 字幕(部分老番/字幕组)
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(bytes)
    }
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(bytes)
    }
    // 先严格 UTF-8;出现非法字节再回退 GB18030 / Big5(GBK 兼容 GB18030)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch { /* 非 UTF-8,继续尝试常见中文编码 */ }
    for (const enc of ['gb18030', 'big5']) {
      try {
        return new TextDecoder(enc, { fatal: true }).decode(bytes)
      } catch { /* 尝试下一种 */ }
    }
    return new TextDecoder('utf-8').decode(bytes)
  }

  // ---------- 播放进度上报 ----------

  private sessionBody(extra: Record<string, unknown> = {}) {
    const a = this.mustAuth()
    return { UserId: a.userId, ...extra }
  }

  reportPlayingStart(body: Record<string, unknown>) {
    return this.request('/emby/Sessions/Playing', { method: 'POST', body: this.sessionBody(body) })
  }

  reportProgress(body: Record<string, unknown>) {
    return this.request('/emby/Sessions/Playing/Progress', {
      method: 'POST',
      body: this.sessionBody(body),
    })
  }

  reportStopped(body: Record<string, unknown>) {
    // keepalive:刷新/关闭页面时上报也能送达(续播位置不丢)
    return this.request('/emby/Sessions/Playing/Stopped', {
      method: 'POST',
      body: this.sessionBody(body),
      keepalive: true,
    })
  }

  markPlayed(itemId: string) {
    const uid = this.mustAuth().userId
    return this.request(`/emby/Users/${uid}/PlayedItems/${itemId}`, { method: 'POST' })
  }

  // ---------- 图片 ----------

  imageUrl(itemId: string, type: 'Primary' | 'Backdrop' | 'Thumb', maxWidth: number): string {
    try {
      return this.url(`/emby/Items/${itemId}/Images/${type}`, { maxWidth, quality: 80 })
    } catch {
      return ''
    }
  }
}
