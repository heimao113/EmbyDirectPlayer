import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useApp } from '../state'
import { createPlaySession, saveLastRoute } from '../player/session'
import { normalizeServer } from '../api/emby'
import { MIRROR_SERVER } from '../config'
import { addRoute, clampRouteName, loadRoutes, removeRoute, updateRoute } from '../player/routes'
import type { RouteEntry } from '../player/routes'
import type { BaseItem, MediaSource, MediaStream } from '../api/types'

/**
 * 播放确认弹窗:版本(媒体源)选择 + 播放线路(主线路/自定义,按账号存本地)。
 * 版本卡片可下拉展开详情(分辨率/帧率/位深/音轨/字幕等),全部取自 Emby 真实字段。
 */

function fmtDur(ticks?: number): string {
  if (!ticks) return ''
  const total = Math.round(ticks / 10_000_000)
  const h = Math.floor(total / 3600)
  const m = Math.round((total % 3600) / 60)
  if (h > 0) return `${h} 小时 ${m} 分`
  return `${Math.max(1, Math.round(total / 60))} 分钟`
}

function fmtSize(bytes?: number): string {
  if (!bytes) return ''
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${Math.round(bytes / 1048576)} MB`
}

function fmtFrameRate(v?: MediaStream): string {
  const fr = v?.RealFrameRate ?? v?.AverageFrameRate
  if (!fr || !isFinite(fr)) return ''
  const s = Number.isInteger(fr) ? String(fr) : fr.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
  return `${s} fps`
}

/** 分辨率档位标签:1080P(1036/1048 这类裁剪 1080p 归为 1080P) */
function resLabel(v?: MediaStream): string {
  const h = v?.Height
  if (!h) return ''
  if (h >= 2160) return '4K'
  if (h >= 1000) return '1080P'
  if (h >= 720) return '720P'
  if (h >= 576) return '576P'
  return `${h}P`
}

/** 标题里的分辨率写法:1080p / 720p / 4K */
function resTitle(v?: MediaStream): string {
  const h = v?.Height
  if (!h) return ''
  if (h >= 2160) return '4K'
  if (h >= 1000) return '1080p'
  if (h >= 720) return '720p'
  if (h >= 576) return '576p'
  return `${h}p`
}

/** 动态范围:能取到精确类型(HDR10/HLG/DOVI)就用,其次 SDR/HDR;取不到就不写(不瞎猜 SDR) */
function rangeLabel(v?: MediaStream): string {
  if (!v) return ''
  const t = (v.VideoRangeType ?? '').toUpperCase()
  const r = (v.VideoRange ?? '').toUpperCase()
  if (t && t !== 'SDR') {
    if (t.includes('DOVI') || t.includes('DOLBY')) return 'DV'
    if (t === 'HDR10PLUS') return 'HDR10+'
    return t
  }
  if (r) return r
  return ''
}

function codecUpper(codec?: string): string {
  return (codec ?? '').toUpperCase()
}

function videoOf(m: MediaSource): MediaStream | undefined {
  return m.MediaStreams?.find((x) => x.Type === 'Video')
}

/** 默认音轨(没标 default 才退回第一条) */
function audioOf(m: MediaSource): MediaStream | undefined {
  const list = m.MediaStreams?.filter((x) => x.Type === 'Audio') ?? []
  return list.find((x) => isDefaultAudio(m, x)) ?? list[0]
}

function isDefaultAudio(m: MediaSource, s: MediaStream): boolean {
  return m.DefaultAudioStreamIndex != null ? s.Index === m.DefaultAudioStreamIndex : Boolean(s.IsDefault)
}

function isDefaultSub(m: MediaSource, s: MediaStream): boolean {
  return m.DefaultSubtitleStreamIndex != null ? s.Index === m.DefaultSubtitleStreamIndex : Boolean(s.IsDefault)
}

const GRAPHIC_SUB_CODECS = ['pgs', 'pgssub', 'dvdsub', 'sup', 'dvbsub']

/** 位图字幕(PGS/DVDSUB 等,客户端原生渲染) */
function isGraphicSub(s: MediaStream): boolean {
  return GRAPHIC_SUB_CODECS.includes((s.Codec ?? '').toLowerCase())
}

/** 默认字幕轨:服务端标默认 > IsDefault > 中文 > 第一条;无字幕返回 null */
function defaultSubIndex(m: MediaSource): number | null {
  const subs = (m.MediaStreams ?? []).filter((x) => x.Type === 'Subtitle')
  if (subs.length === 0) return null
  const pick =
    (m.DefaultSubtitleStreamIndex != null
      ? subs.find((s) => s.Index === m.DefaultSubtitleStreamIndex)
      : undefined) ??
    subs.find((s) => s.IsDefault) ??
    subs.find((s) => (s.Language ?? '').toLowerCase().startsWith('zh')) ??
    subs[0]
  return pick.Index
}

const LANG_NAME: Record<string, string> = {
  jpn: '日语', ja: '日语', eng: '英语', en: '英语', chi: '中文', zho: '中文',
  'zh-cn': '简体中文', 'zh-sg': '简体中文', 'zh-hans': '简体中文',
  'zh-tw': '繁体中文', 'zh-hk': '繁体中文(香港)', 'zh-hant': '繁体中文', zh: '中文',
  kor: '韩语', ko: '韩语', fre: '法语', fra: '法语', ger: '德语', deu: '德语',
  spa: '西班牙语', es: '西班牙语', por: '葡萄牙语', rus: '俄语', ita: '意大利语',
  tha: '泰语', vie: '越南语', ind: '印尼语', ara: '阿拉伯语',
}

const DISPLAY_LANG_NAME: Record<string, string> = {
  'Chinese Simplified': '简体中文',
  'Chinese Traditional': '繁体中文',
  Chinese: '中文',
  Japanese: '日语',
  English: '英语',
  Korean: '韩语',
  French: '法语',
  German: '德语',
  Spanish: '西班牙语',
  Portuguese: '葡萄牙语',
  Russian: '俄语',
  Italian: '意大利语',
}

/** 语言显示名:优先用 Emby 的 DisplayLanguage,其次语言码映射,都没有就留空(不编造) */
function langLabel(s: MediaStream): string {
  const dl = (s.DisplayLanguage ?? '').trim()
  if (dl) {
    if (DISPLAY_LANG_NAME[dl]) return DISPLAY_LANG_NAME[dl]
    const dk = dl.toLowerCase()
    if (LANG_NAME[dk]) return LANG_NAME[dk]
  }
  const raw = (s.Language ?? '').trim()
  if (!raw) return ''
  const k = raw.toLowerCase().replace('_', '-')
  return LANG_NAME[k] ?? LANG_NAME[k.split('-')[0]] ?? raw
}

function channelLabel(a: MediaStream): string {
  const ch = a.Channels
  if (!ch) return ''
  if (ch === 1) return '1.0'
  if (ch === 2) return '2.0'
  if (ch === 6) return '5.1'
  if (ch === 7) return '6.1'
  if (ch === 8) return '7.1'
  return `${ch}ch`
}

function audioMeta(a: MediaStream): string {
  return [
    a.BitRate ? `${Math.round(a.BitRate / 1000)} kbps` : '',
    a.SampleRate ? `${+(a.SampleRate / 1000).toFixed(1)} kHz` : '',
    a.BitDepth ? `${a.BitDepth}-bit` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/** 版本标题:分辨率 + 动态范围 + 编码,如 "1080p SDR HEVC" */
function sourceTitle(m: MediaSource): string {
  const v = videoOf(m)
  return [resTitle(v), rangeLabel(v), codecUpper(v?.Codec)].filter(Boolean).join(' ')
}

/** 折叠态一行简要信息:码率 · 大小 · 时长 */
function sourceMeta(m: MediaSource, fallbackTicks?: number): string[] {
  const v = videoOf(m)
  const bitrate = v?.BitRate ?? m.Bitrate
  return [
    bitrate ? `${(bitrate / 1_000_000).toFixed(1)} Mbps` : '',
    fmtSize(m.Size),
    fmtDur(m.RunTimeTicks ?? fallbackTicks),
  ].filter(Boolean)
}

const Chevron = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="6 9 12 15 18 9" />
  </svg>
)

/** 版本展开详情:参数网格 + 音轨列表 + 字幕列表 */
function VersionDetail({
  m,
  fallbackTicks,
  selected,
  onSelect,
  selectedSub,
  onSelectSub,
}: {
  m: MediaSource
  fallbackTicks?: number
  selected: boolean
  onSelect: () => void
  selectedSub: number | null
  onSelectSub: (index: number) => void
}) {
  const v = videoOf(m)
  const audios = (m.MediaStreams ?? []).filter((x) => x.Type === 'Audio')
  const subs = (m.MediaStreams ?? []).filter((x) => x.Type === 'Subtitle')
  const [openAudio, setOpenAudio] = useState(false)
  const [openSub, setOpenSub] = useState(true)

  const facts: { k: string; v: string }[] = [
    { k: '分辨率', v: v?.Width && v?.Height ? `${v.Width} × ${v.Height}` : v?.Height ? `${v.Height}P` : '—' },
    { k: '动态范围', v: rangeLabel(v) || '—' },
    { k: '编码', v: codecUpper(v?.Codec) || '—' },
    { k: '容器', v: m.Container ? m.Container.toUpperCase() : '—' },
    { k: '帧率', v: fmtFrameRate(v) || '—' },
    { k: '文件大小', v: fmtSize(m.Size) || '—' },
    { k: '时长', v: fmtDur(m.RunTimeTicks ?? fallbackTicks) || '—' },
    { k: '位深', v: v?.BitDepth ? `${v.BitDepth}-bit` : '—' },
  ]

  const defAudio = audioOf(m)
  const audioSummary = defAudio ? langLabel(defAudio) : ''
  const subSummary = [...new Set(subs.map((s) => langLabel(s)).filter(Boolean))].join('、')

  return (
    <div className="pd-detail">
      <div className="pd-facts">
        {facts.map((f) => (
          <div className="pd-fact" key={f.k}>
            <span>{f.k}</span>
            <b title={f.v}>{f.v}</b>
          </div>
        ))}
      </div>

      {audios.length > 0 && (
        <div className={`pd-tr-sec ${openAudio ? 'open' : ''}`}>
          <div className="pd-tr-head" onClick={() => setOpenAudio((x) => !x)}>
            <span className="pd-tr-label">
              音轨{audioSummary && <em>{audioSummary}</em>}
            </span>
            <span className="pd-tr-right">
              <span className="pd-tr-count">共 {audios.length} 条</span>
              <span className="pd-tr-chev"><Chevron /></span>
            </span>
          </div>
          {openAudio && (
            <div className="pd-tr-list">
              {audios.map((a) => {
                const name = [codecUpper(a.Codec), channelLabel(a), langLabel(a)].filter(Boolean).join(' · ')
                const meta = audioMeta(a)
                return (
                  <div className="pd-tr-row" key={a.Index}>
                    <span className="pd-tr-name">
                      {name || `音轨 ${a.Index + 1}`}
                      {a.Title && <i> · {a.Title}</i>}
                    </span>
                    <span className="pd-tr-tags">
                      {isDefaultAudio(m, a) && <b className="pd-tag-def">默认</b>}
                      {meta && <small>{meta}</small>}
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {subs.length > 0 && (
        <div className={`pd-tr-sec ${openSub ? 'open' : ''}`}>
          <div className="pd-tr-head" onClick={() => setOpenSub((x) => !x)}>
            <span className="pd-tr-label">
              字幕{subSummary && <em>{subSummary}</em>}
            </span>
            <span className="pd-tr-right">
              <span className="pd-tr-count">共 {subs.length} 条</span>
              <span className="pd-tr-chev"><Chevron /></span>
            </span>
          </div>
          {openSub && (
            <div className="pd-tr-list">
              {subs.map((s) => {
                const active = selectedSub === s.Index
                return (
                  <button
                    key={s.Index}
                    className={`pd-sub-row ${active ? 'active' : ''}`}
                    onClick={() => onSelectSub(s.Index)}
                    role="radio"
                    aria-checked={active}
                    title="选择该字幕"
                  >
                    <span className="pd-sub-radio" />
                    <span className="pd-tr-name">
                      {[langLabel(s) || '未知语言', codecUpper(s.Codec)].filter(Boolean).join(' · ')}
                      {s.Title && <i> · {s.Title}</i>}
                    </span>
                    <span className="pd-tr-tags">
                      {isDefaultSub(m, s) && <b className="pd-tag-def">默认</b>}
                      {s.IsForced && <b className="pd-tag-def">强制</b>}
                      {s.IsExternal && <b className="pd-tag-ext">外挂</b>}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="pd-detail-foot">
        <button
          className={`pd-select-btn ${selected ? 'on' : ''}`}
          onClick={(e) => {
            e.stopPropagation()
            if (!selected) onSelect()
          }}
          disabled={selected}
        >
          {selected ? '✓ 当前已选版本' : '选择此版本'}
        </button>
      </div>
    </div>
  )
}

export default function PlayDialog({ item, onClose }: { item: BaseItem; onClose: () => void }) {
  const { auth, api } = useApp()
  const navigate = useNavigate()
  const [detail, setDetail] = useState<BaseItem | null>(null)
  const [sel, setSel] = useState(0)
  const [expanded, setExpanded] = useState<number | null>(null)
  const [subSel, setSubSel] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)

  // 自定义线路:按账号分 key 存本地(localStorage),不与其他账号共用
  const uid = auth?.userId ?? ''
  const [routes, setRoutes] = useState<RouteEntry[]>(() => (uid ? loadRoutes(uid) : []))
  const [routeId, setRouteId] = useState<string>('main')
  const [adding, setAdding] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newUrl, setNewUrl] = useState('')
  const [routeErr, setRouteErr] = useState('')

  useEffect(() => {
    // 切换账号时重新加载该账号自己的线路列表
    setRoutes(uid ? loadRoutes(uid) : [])
    setRouteId('main')
    setAdding(false)
    setEditingId(null)
  }, [uid])

  const selectedCustomRoute = routes.find((r) => r.id === routeId)

  useEffect(() => {
    let cancelled = false
    api
      .item(item.Id)
      .then((it) => {
        if (!cancelled) setDetail(it)
      })
      .catch(() => {})
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      cancelled = true
      document.removeEventListener('keydown', onKey)
    }
  }, [api, item.Id, onClose])

  const sources: MediaSource[] = detail?.MediaSources ?? (item.MediaSources ?? [])
  const ms = sources[sel] ?? sources[0]
  const selectedTitle = ms ? sourceTitle(ms) : ''
  // 当前版本下最终生效的字幕轨(未手动选时显示默认轨)
  const selectedSubIndex = ms ? subSel ?? defaultSubIndex(ms) : null
  const chooseVersion = (i: number) => {
    if (i !== sel) setSubSel(null)
    setSel(i)
  }

  const resetRouteForm = () => {
    setAdding(false)
    setEditingId(null)
    setNewName('')
    setNewUrl('')
    setRouteErr('')
  }

  const openAddRoute = () => {
    if (adding && !editingId) {
      resetRouteForm()
      return
    }
    setEditingId(null)
    setAdding(true)
    setNewName('')
    setNewUrl('')
    setRouteErr('')
  }

  const openEditRoute = (r: RouteEntry) => {
    setAdding(true)
    setEditingId(r.id)
    setNewName(r.name)
    setNewUrl(r.url)
    setRouteErr('')
  }

  const saveRoute = () => {
    setRouteErr('')
    if (!uid) return
    const raw = newUrl.trim()
    if (!raw) {
      setRouteErr('请填写线路地址')
      return
    }
    const url = normalizeServer(raw)
    try {
      const u = new URL(url)
      if (!/^https?:$/.test(u.protocol) || !u.hostname || /\s/.test(raw)) throw new Error('bad')
    } catch {
      setRouteErr('地址格式不对,类似 https://server2.example.com')
      return
    }
    let name = clampRouteName(newName)
    if (!name) {
      try {
        name = clampRouteName(new URL(url).host) || '线路'
      } catch {
        name = '线路'
      }
    }
    if (editingId) {
      const list = updateRoute(uid, editingId, name, url)
      setRoutes(list)
      setRouteId(editingId)
    } else {
      const list = addRoute(uid, name, url)
      setRoutes(list)
      setRouteId(list[list.length - 1].id)
    }
    resetRouteForm()
  }

  const delRoute = (id: string) => {
    if (!uid) return
    setRoutes(removeRoute(uid, id))
    if (routeId === id) setRouteId('main')
    if (editingId === id) resetRouteForm()
  }

  const start = () => {
    if (busy) return
    setBusy(true)
    let srv: string | undefined
    let routeName = '主线路'
    if (routeId === 'mirror') {
      srv = MIRROR_SERVER ? normalizeServer(MIRROR_SERVER) : undefined
      routeName = '备用线路'
    } else if (routeId !== 'main') {
      const r = routes.find((x) => x.id === routeId)
      srv = r?.url
      routeName = r?.name || '主线路'
    }
    const clampedName = clampRouteName(routeName) || '主线路'
    saveLastRoute({ srv, routeName: clampedName })
    const sid = createPlaySession({
      itemId: item.Id,
      mode: 'direct',
      srv,
      routeName: clampedName,
      msId: ms?.Id,
      subIndex: selectedSubIndex ?? undefined,
    })
    navigate(`/play/${item.Id}?session=${sid}`)
  }

  const isEpisode = item.Type === 'Episode'
  const sub = [
    isEpisode ? item.SeriesName : '',
    isEpisode && item.ParentIndexNumber != null ? `第${item.ParentIndexNumber}季` : '',
    isEpisode && item.IndexNumber != null ? `第${item.IndexNumber}集` : !isEpisode ? item.ProductionYear ?? '' : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="play-dialog-mask" onClick={onClose}>
      <div className="play-dialog" onClick={(e) => e.stopPropagation()}>
        <div
          className="pd-head"
          style={{
            backgroundImage: item.ImageTags?.Primary
              ? `url(${api.imageUrl(item.Id, 'Primary', 800)})`
              : item.SeriesId
                ? `url(${api.imageUrl(item.SeriesId, 'Backdrop', 800)})`
                : undefined,
          }}
        >
          <div className="pd-head-shade" />
          <button className="pd-close" onClick={onClose} aria-label="关闭">
            ✕
          </button>
          <span className="pd-badge">{isEpisode ? '剧集' : '电影'}</span>
          <h3 className="pd-head-title">{item.Name}</h3>
          {sub && <div className="pd-sub">{sub}</div>}
        </div>
        <div className="pd-body">
          {sources.length > 0 && (
            <>
              <div className="pd-label-row">
                <span className="pd-label">版本</span>
                <span className="pd-count">{sources.length} 个可选版本</span>
              </div>
              {sources.map((m, i) => {
                const v = videoOf(m)
                const title = sourceTitle(m)
                const meta = sourceMeta(m, item.RunTimeTicks)
                const chips = [resLabel(v), rangeLabel(v), codecUpper(v?.Codec)].filter(Boolean)
                const open = expanded === i
                return (
                  <div key={m.Id ?? i} className={`pd-ver ${i === sel ? 'active' : ''}`}>
                    <div
                      className="pd-card"
                      onClick={() => chooseVersion(i)}
                      role="radio"
                      aria-checked={i === sel}
                      title="点击选择该版本"
                    >
                      <span className="pd-check" />
                      <span className="pd-card-main">
                        <b>
                          {title || `版本 ${i + 1}`}
                          {sources.length > 1 ? ` #${i + 1}` : ''}
                        </b>
                        <span className="pd-ver-tags">
                          {chips.map((c, j) => (
                            <span className="pd-chip" key={j}>{c}</span>
                          ))}
                          {meta.length > 0 && <span className="pd-ver-meta">{meta.join(' · ')}</span>}
                        </span>
                      </span>
                      <button
                        className={`pd-expand-btn ${open ? 'open' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          setExpanded(open ? null : i)
                        }}
                        aria-expanded={open}
                        aria-label="展开版本详情"
                        title={open ? '收起版本详情' : '展开版本详情'}
                      >
                        <Chevron />
                      </button>
                    </div>
                    {open && (
                      <VersionDetail
                        m={m}
                        fallbackTicks={item.RunTimeTicks}
                        selected={i === sel}
                        onSelect={() => {
                          chooseVersion(i)
                          setExpanded(null)
                        }}
                        selectedSub={i === sel ? selectedSubIndex : defaultSubIndex(m)}
                        onSelectSub={(idx) => {
                          if (i !== sel) chooseVersion(i)
                          setSubSel(idx)
                        }}
                      />
                    )}
                  </div>
                )
              })}
            </>
          )}

          <div className="pd-label-row">
            <span className="pd-label">播放线路</span>
            <span className="pd-ready">已就绪</span>
          </div>
          <div className="pd-routes">
            <button className={`pd-route ${routeId === 'main' ? 'active' : ''}`} onClick={() => setRouteId('main')} title={auth?.server}>
              主线路
            </button>
            {MIRROR_SERVER && (
              <button className={`pd-route ${routeId === 'mirror' ? 'active' : ''}`} onClick={() => setRouteId('mirror')} title={MIRROR_SERVER}>
                备用线路
              </button>
            )}
            {routes.map((r) => (
              <button
                key={r.id}
                className={`pd-route ${routeId === r.id ? 'active' : ''}`}
                onClick={() => setRouteId(r.id)}
                title={r.url}
              >
                {r.name}
              </button>
            ))}
            <button className="pd-route pd-route-add" onClick={openAddRoute}>
              ＋ 添加线路
            </button>
          </div>
          {selectedCustomRoute && (
            <div className="pd-route-actions">
              <button
                type="button"
                className="pd-route-act"
                onClick={() => openEditRoute(selectedCustomRoute)}
              >
                编辑
              </button>
              <button
                type="button"
                className="pd-route-act danger"
                onClick={() => delRoute(selectedCustomRoute.id)}
              >
                删除
              </button>
            </div>
          )}
          {adding && (
            <div className="pd-add-box">
              <input
                className="pd-input"
                value={newName}
                maxLength={4}
                onChange={(e) => setNewName(Array.from(e.target.value).slice(0, 4).join(''))}
                placeholder={editingId ? '线路名称(最多4字)' : '线路名称(最多4字,可选)'}
              />
              <input
                className="pd-input"
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
                placeholder="https://server2.example.com"
                onKeyDown={(e) => { if (e.key === 'Enter') saveRoute() }}
              />
              <button className="pd-btn-save" onClick={saveRoute}>{editingId ? '保存修改' : '保存'}</button>
              <button className="pd-btn-cancel" onClick={resetRouteForm}>取消</button>
            </div>
          )}
          {routeErr && <div className="pd-route-err">{routeErr}</div>}

          <button className="pd-start" onClick={start} disabled={busy}>
            ▶ 开始播放{selectedTitle ? ` · ${selectedTitle}` : ''}
          </button>
        </div>
      </div>
    </div>
  )
}
