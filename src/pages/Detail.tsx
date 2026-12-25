import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useApp } from '../state'
import PlayDialog from './PlayDialog'
import PosterCard from '../components/PosterCard'
import type { BaseItem, PersonInfo } from '../api/types'

function fmtTicks(ticks?: number): string {
  if (!ticks) return '0:00'
  const total = Math.round(ticks / 10_000_000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

function personRole(p: PersonInfo): string {
  if (p.Role) return `饰 ${p.Role}`
  switch (p.Type) {
    case 'Director':
      return '导演'
    case 'Writer':
      return '编剧'
    case 'Producer':
      return '制片'
    case 'Composer':
      return '音乐'
    default:
      return '演员'
  }
}

export default function Detail() {
  const { id } = useParams<{ id: string }>()
  const { api } = useApp()
  const [item, setItem] = useState<BaseItem | null>(null)
  const [seasons, setSeasons] = useState<BaseItem[]>([])
  const [seasonId, setSeasonId] = useState<string | null>(null)
  const [episodes, setEpisodes] = useState<BaseItem[]>([])
  const [similar, setSimilar] = useState<BaseItem[]>([])
  const [asc, setAsc] = useState(true)
  const [expanded, setExpanded] = useState(false)
  const [fav, setFav] = useState(false)
  const [playDialog, setPlayDialog] = useState<BaseItem | null>(null)
  const [error, setError] = useState('')

  // 简介是否真的溢出(决定「展开」按钮显不显示)
  const overviewRef = useRef<HTMLParagraphElement | null>(null)
  const [overviewOverflow, setOverviewOverflow] = useState(false)
  // 演职人员行左右滚动
  const peopleRef = useRef<HTMLDivElement | null>(null)
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)

  // 选集在外面完成:主按钮/选集行都打开播放确认弹窗(版本/线路/外部播放器)
  const openPlayDialog = async (): Promise<BaseItem | null> => {
    if (!item) return null
    if (item.Type !== 'Series') return item
    const s1 = seasons.find((se) => se.IndexNumber === 1) ?? seasons[0]
    if (!s1) return null
    const eps = await api.episodes(item.Id, s1.Id).catch(() => [])
    return eps.find((e) => !e.UserData?.Played) ?? eps[0] ?? null
  }
  const playLabel = item
    ? item.Type === 'Series'
      ? '立即播放'
      : (item.UserData?.PlaybackPositionTicks ?? 0) > 0
        ? `继续播放 ${Math.round(((item.UserData?.PlaybackPositionTicks ?? 0) / (item.RunTimeTicks || 1)) * 100)}%`
        : '立即播放'
    : '立即播放'

  useEffect(() => {
    if (!id) return
    let cancelled = false
    setItem(null)
    setSeasons([])
    setSeasonId(null)
    setEpisodes([])
    setSimilar([])
    setExpanded(false)
    setOverviewOverflow(false)
    setError('')
    api
      .item(id)
      .then(async (it) => {
        if (cancelled) return
        setItem(it)
        setFav(Boolean(it.UserData?.IsFavorite))
        if (it.Type === 'Series') {
          const ss = await api.seasons(it.Id)
          if (cancelled) return
          setSeasons(ss)
          // 默认选第 1 季正片(uhd 行为),没有正片再选第一个
          const s1 = ss.find((x) => x.IndexNumber === 1) ?? ss[0]
          if (s1) setSeasonId(s1.Id)
        }
        // 更多推荐(相似接口为空时按同体裁兜底;失败静默隐藏该板块)
        api.similar(it.Id, it.Genres, 12).then((sim) => {
          if (!cancelled) setSimilar(sim)
        }).catch(() => {})
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => { cancelled = true }
  }, [api, id])

  useEffect(() => {
    if (!seasonId) {
      setEpisodes([])
      return
    }
    let cancelled = false
    // episodes 需要 SeriesId(路径)+ SeasonId(过滤),剧集详情页两者都有
    if (item?.Type === 'Series' && item.Id) {
      api.episodes(item.Id, seasonId)
        .then((eps) => { if (!cancelled) setEpisodes(eps) })
        .catch(() => { if (!cancelled) setEpisodes([]) })
    }
    return () => { cancelled = true }
  }, [api, seasonId, item])

  // 简介溢出检测:只有实际被截断(超过 4 行)时才显示「展开」按钮
  useEffect(() => {
    if (expanded) return
    const el = overviewRef.current
    if (!el) return
    const check = () => setOverviewOverflow(el.scrollHeight - el.clientHeight > 2)
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [item, expanded])

  // 演职人员行:判断能否左右滚动(显示/隐藏箭头并置灰边界)
  useEffect(() => {
    const el = peopleRef.current
    if (!el) return
    const update = () => {
      setCanLeft(el.scrollLeft > 4)
      setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', update)
      ro.disconnect()
    }
  }, [item])

  if (error) return <div className="page-error">加载失败:{error}</div>
  if (!item) return <div className="page-loading">加载中…</div>

  const isMovie = item.Type === 'Movie'
  const scrollPeople = (dir: number) => {
    const el = peopleRef.current
    if (el) el.scrollBy({ left: dir * Math.max(240, el.clientWidth * 0.6), behavior: 'smooth' })
  }
  const toggleFav = () => {
    const next = !fav
    setFav(next)
    api.setFavorite(item.Id, next).catch(() => setFav(!next))
  }

  const chips = [
    item.ProductionYear ? { text: String(item.ProductionYear) } : null,
    item.Type === 'Series' && seasons.length > 0 ? { text: `${seasons.length} 季` } : null,
    item.OfficialRating ? { text: item.OfficialRating } : null,
    ...(item.Genres?.slice(0, 3) ?? []).map((g) => ({ text: g })),
  ].filter(Boolean) as { text: string }[]

  const orderedEpisodes = asc ? episodes : [...episodes].reverse()

  return (
    <div className="detail-page">
      <div
        className="detail-backdrop"
        style={{
          backgroundImage:
            (item.BackdropImageTags?.length ?? 0) > 0 || item.ImageTags?.Primary
              ? `url(${api.imageUrl(item.Id, item.BackdropImageTags?.length ? 'Backdrop' : 'Primary', 1600)})`
              : undefined,
        }}
      />
      <div className="detail-body">
        {/* ===== 首屏:海报 + 主信息 + 右侧资料栏 ===== */}
        <div className="detail-hero">
          {item.ImageTags?.Primary && (
            <img className="detail-poster" src={api.imageUrl(item.Id, 'Primary', 500)} alt={item.Name} />
          )}

          <div className="detail-main">
            <div className="detail-chips">
              <span className="detail-type-badge">
                {item.Type === 'Series' ? '剧集' : item.Type === 'Movie' ? '电影' : '视频'}
              </span>
              {chips.map((c) => (
                <span key={c.text} className="detail-chip">{c.text}</span>
              ))}
              {item.CommunityRating ? (
                <span className="detail-chip badge-rate">★ {item.CommunityRating.toFixed(1)}</span>
              ) : null}
            </div>

            <h1 className="detail-title">{item.Name}</h1>
            {item.OriginalTitle && item.OriginalTitle !== item.Name && (
              <div className="detail-origtitle">{item.OriginalTitle}</div>
            )}

            {(isMovie || item.Type === 'Episode' || item.Type === 'Video' || item.Type === 'Series') && (
              <div className="detail-actions">
                <button
                  className="cta-primary"
                  onClick={() => { void openPlayDialog().then((t) => t && setPlayDialog(t)) }}
                >
                  ▶ {playLabel}
                </button>
                <button className={`cta-ghost ${fav ? 'fav-on' : ''}`} onClick={toggleFav}>
                  {fav ? '♥ 已收藏' : '♡ 加入收藏'}
                </button>
              </div>
            )}

            {item.Overview && (
              <div className="detail-overview-wrap">
                <p
                  ref={overviewRef}
                  className={`detail-overview ${expanded ? 'expanded' : ''}`}
                >
                  {item.Overview}
                </p>
                {(overviewOverflow || expanded) && (
                  <button className="detail-expand" onClick={() => setExpanded((v) => !v)}>
                    {expanded ? '收起' : '展开'}
                  </button>
                )}
              </div>
            )}
          </div>

          <aside className="detail-facts">
            <div className="facts-title">剧集信息</div>
            <dl className="facts-list">
              <div className="fact-row"><dt>剧名</dt><dd>{item.Name}</dd></div>
              {(item.PremiereDate || item.ProductionYear) && (
                <div className="fact-row">
                  <dt>首播</dt>
                  <dd>{item.PremiereDate ? item.PremiereDate.slice(0, 10) : item.ProductionYear}</dd>
                </div>
              )}
              {item.Type === 'Series' && (
                <div className="fact-row"><dt>季数</dt><dd>{seasons.length} 季</dd></div>
              )}
              {item.Type !== 'Series' && item.RunTimeTicks ? (
                <div className="fact-row"><dt>时长</dt><dd>{fmtTicks(item.RunTimeTicks)}</dd></div>
              ) : null}
              {item.OfficialRating && (
                <div className="fact-row"><dt>分级</dt><dd>{item.OfficialRating}</dd></div>
              )}
              {item.Genres && item.Genres.length > 0 && (
                <div className="fact-row"><dt>类型</dt><dd>{item.Genres.join(' / ')}</dd></div>
              )}
              {item.CommunityRating ? (
                <div className="fact-row"><dt>评分</dt><dd>★ {item.CommunityRating.toFixed(1)}</dd></div>
              ) : null}
            </dl>
          </aside>
        </div>

        {playDialog && <PlayDialog item={playDialog} onClose={() => setPlayDialog(null)} />}

        {/* ===== 演职人员 ===== */}
        {item.People && item.People.length > 0 && (
          <section className="detail-section detail-people">
            <div className="section-head">
              <h2>演职人员</h2>
              {(canLeft || canRight) && (
                <div className="row-nav">
                  <button
                    className="row-nav-btn"
                    disabled={!canLeft}
                    onClick={() => scrollPeople(-1)}
                    aria-label="向左滚动"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                  </button>
                  <button
                    className="row-nav-btn"
                    disabled={!canRight}
                    onClick={() => scrollPeople(1)}
                    aria-label="向右滚动"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                  </button>
                </div>
              )}
            </div>
            <div className="people-row" ref={peopleRef}>
              {item.People.slice(0, 18).map((p, i) => (
                <div className="person" key={`${p.Id ?? p.Name}-${i}`}>
                  <span className="person-avatar">
                    <span className="person-initial">{p.Name.slice(0, 1)}</span>
                    {p.Id && p.PrimaryImageTag ? (
                      <img
                        src={api.imageUrl(p.Id, 'Primary', 96)}
                        alt={p.Name}
                        loading="lazy"
                        onError={(e) => { e.currentTarget.style.display = 'none' }}
                      />
                    ) : null}
                  </span>
                  <div className="person-meta">
                    <div className="person-name" title={p.Name}>{p.Name}</div>
                    <div className="person-role">{personRole(p)}</div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* ===== 剧集列表 ===== */}
        {item.Type === 'Series' && (
          <section className="detail-section detail-episodes">
            <div className="section-head">
              <h2>剧集列表 <span className="count">{seasons.length} 季</span></h2>
            </div>
            <div className="season-tabs">
              {seasons.map((s) => (
                <button
                  key={s.Id}
                  className={`season-tab ${s.Id === seasonId ? 'active' : ''}`}
                  onClick={() => setSeasonId(s.Id)}
                >
                  {s.Name}
                </button>
              ))}
              <span className="spacer" />
              <button className="order-toggle" onClick={() => setAsc(!asc)}>{asc ? '正序' : '倒序'}</button>
            </div>
            <div className="episode-grid">
              {orderedEpisodes.map((ep, idx) => {
                const epPos = ep.UserData?.PlaybackPositionTicks ?? 0
                const pct = ep.RunTimeTicks ? Math.min(100, (epPos / ep.RunTimeTicks) * 100) : 0
                const epNo = ep.IndexNumber ?? idx + 1
                return (
                  <div
                    key={ep.Id}
                    className={`episode-card ${ep.UserData?.Played ? 'played' : ''}`}
                    onClick={() => setPlayDialog(ep)}
                  >
                    <span className="episode-num">{String(epNo).padStart(2, '0')}</span>
                    <div className="episode-thumb">
                      {ep.ImageTags?.Primary ? (
                        <img src={api.imageUrl(ep.Id, 'Primary', 320)} loading="lazy" alt="" />
                      ) : null}
                      {pct > 0 && (
                        <div className="progress-track">
                          <div className="progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </div>
                    <div className="episode-info">
                      <div className="episode-name" title={ep.Name}>{ep.Name}</div>
                      <div className="episode-meta">
                        {fmtTicks(ep.RunTimeTicks)}
                        {ep.PremiereDate ? ` · ${ep.PremiereDate.slice(0, 10)}` : ''}
                        {pct > 0 ? ` · 看到 ${Math.round(pct)}%` : ''}
                      </div>
                      {ep.Overview ? <p className="episode-overview">{ep.Overview}</p> : null}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {/* ===== 更多推荐 ===== */}
        {similar.length > 0 && (
          <section className="detail-section detail-similar">
            <div className="section-head">
              <h2>更多推荐 <span className="count">{similar.length} 部</span></h2>
            </div>
            <div className="poster-row">
              {similar.map((it) => (
                <PosterCard key={it.Id} item={it} width={168} />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
