import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useApp } from '../state'
import { createPlaySession } from '../player/session'
import { normalizeServer } from '../api/emby'
import { MIRROR_SERVER } from '../config'
import type { BaseItem, MediaSource } from '../api/types'

/**
 * UHD 式播放确认弹窗:版本(媒体源)选择 + 播放线路 + 外部播放器唤起。
 * 选集在详情页完成,这里只做播放确认。
 */

function fmtDur(ticks?: number): string {
  if (!ticks) return '—'
  return `${Math.round(ticks / 600000000)} 分钟`
}

function fmtSize(bytes?: number): string {
  if (!bytes) return '—'
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${Math.round(bytes / 1048576)} MB`
}

function resLabel(vHeight?: number, vWidth?: number): string {
  if (!vHeight) return '原画'
  if (vHeight >= 2160) return '4K'
  if (vHeight >= 1080) return '1080P'
  if (vHeight >= 720) return '720P'
  return `${vHeight}P`
}

export default function PlayDialog({ item, onClose }: { item: BaseItem; onClose: () => void }) {
  const { api } = useApp()
  const navigate = useNavigate()
  const [detail, setDetail] = useState<BaseItem | null>(null)
  const [sel, setSel] = useState(0)
  const [route, setRoute] = useState<'main' | 'mirror'>('main')
  const [busy, setBusy] = useState(false)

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
  const v = ms?.MediaStreams?.find((x) => x.Type === 'Video')
  const a = ms?.MediaStreams?.find((x) => x.Type === 'Audio')

  const versionName = [
    resLabel(v?.Height, v?.Width),
    (v as { VideoRange?: string })?.VideoRange ?? 'SDR',
    (v?.Codec ?? '').toUpperCase(),
  ]
    .filter(Boolean)
    .join(' ')

  const start = () => {
    if (busy) return
    setBusy(true)
    const srv = route === 'mirror' && MIRROR_SERVER ? normalizeServer(MIRROR_SERVER) : undefined
    const sid = createPlaySession({
      itemId: item.Id,
      mode: 'direct',
      srv,
      msId: ms?.Id,
    })
    navigate(`/play/${item.Id}?session=${sid}`)
  }

  const directUrl = ms
    ? api.mediaUrl(`/emby/Videos/${item.Id}/stream.${ms.Container || 'mkv'}`, {
        Static: 'true',
        MediaSourceId: ms.Id,
      })
    : ''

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
                {sources.length > 1 && <span className="pd-count">共 {sources.length} 个</span>}
              </div>
              {sources.map((m, i) => {
                const vv = m.MediaStreams?.find((x) => x.Type === 'Video')
                const aa = m.MediaStreams?.find((x) => x.Type === 'Audio')
                const tags = [
                  resLabel(vv?.Height, vv?.Width),
                  (vv as { VideoRange?: string })?.VideoRange ?? '',
                  (vv?.Codec ?? '').toUpperCase(),
                  vv?.BitRate ? `${(vv.BitRate / 1_000_000).toFixed(1)} Mbps` : '',
                  fmtSize(m.Size),
                  fmtDur(m.RunTimeTicks ?? item.RunTimeTicks),
                  aa?.Codec ? `${aa.Codec.toUpperCase()} ${aa.Channels ?? ''}ch` : '',
                ].filter(Boolean)
                return (
                  <button key={m.Id ?? i} className={`pd-card ${i === sel ? 'active' : ''}`} onClick={() => setSel(i)}>
                    <span className="pd-check">{i === sel ? '✓' : ''}</span>
                    <span className="pd-card-main">
                      <b>
                        {versionName}
                        {sources.length > 1 ? ` #${i + 1}` : ''}
                      </b>
                      <span className="pd-tags">{tags.map((t, j) => <em key={j}>{t}</em>)}</span>
                    </span>
                  </button>
                )
              })}
            </>
          )}

          <div className="pd-label-row">
            <span className="pd-label">播放线路</span>
            <span className="pd-ready">已就绪</span>
          </div>
          <div className="pd-routes">
            <button className={`pd-route ${route === 'main' ? 'active' : ''}`} onClick={() => setRoute('main')}>
              主线路 ✓
            </button>
            {MIRROR_SERVER && (
              <button className={`pd-route ${route === 'mirror' ? 'active' : ''}`} onClick={() => setRoute('mirror')}>
                备用线路
              </button>
            )}
          </div>

          <button className="pd-start" onClick={start} disabled={busy}>
            ▶ 开始播放{sources.length > 0 ? ` · ${versionName}` : ''}
          </button>

          <div className="pd-label-row">
            <span className="pd-label">外部播放器</span>
          </div>
          <div className="pd-ext">
            <a className="pd-ext-btn" href={`potplayer://${directUrl}`} title="需本机已安装 PotPlayer">
              <span className="pd-ext-ico">↗</span>
              <span>
                <b>PotPlayer</b>
                <small>不同步进度</small>
              </span>
            </a>
            <a className="pd-ext-btn" href={`mpv://${directUrl}`} title="需本机已安装 mpv">
              <span className="pd-ext-ico">↗</span>
              <span>
                <b>mpv</b>
                <small>不同步进度</small>
              </span>
            </a>
          </div>
        </div>
      </div>
    </div>
  )
}
