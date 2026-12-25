import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useApp } from '../state'
import PosterCard from '../components/PosterCard'
import { cleanLibraryName } from '../utils/libraryName'
import { createPlaySession, loadLastRoute } from '../player/session'
import type { BaseItem } from '../api/types'
import type { EmbyApi } from '../api/emby'

/** 顶栏 Hero 自动轮换间隔:原来 8s 太快,放慢到 16s */
const HERO_INTERVAL = 16000

function heroBackdrop(api: EmbyApi, it: BaseItem): string {
  return (it.BackdropImageTags?.length ?? 0) > 0
    ? api.imageUrl(it.Id, 'Backdrop', 1600)
    : it.ImageTags?.Primary
      ? api.imageUrl(it.Id, 'Primary', 900)
      : ''
}

function heroThumbImg(api: EmbyApi, h: BaseItem): string {
  return h.ImageTags?.Primary
    ? api.imageUrl(h.Id, 'Primary', 120)
    : (h.BackdropImageTags?.length ?? 0) > 0
      ? api.imageUrl(h.Id, 'Backdrop', 240)
      : ''
}

function fmtRemain(posTicks?: number, totalTicks?: number): string {
  if (!posTicks || !totalTicks) return ''
  const left = Math.max(0, Math.round((totalTicks - posTicks) / 10_000_000))
  if (left < 60) return `${left}秒`
  const h = Math.floor(left / 3600)
  const m = Math.round((left % 3600) / 60)
  return h > 0 ? `${h}小时${m}分` : `${m}分钟`
}

/**
 * 顶部大图 Hero:独立组件承载轮播状态,
 * 切换番剧时只重渲染这一小块(不再带着下面的继续观看/海报行整体重绘),消除卡顿。
 */
function HeroBanner({ heroes, api }: { heroes: BaseItem[]; api: EmbyApi }) {
  const navigate = useNavigate()
  const [idx, setIdx] = useState(0)
  const idxRef = useRef(0)
  // 持有预加载 Image 引用,防止被 GC;配合 decode() 提前把图片解码好
  const preloadedRef = useRef<HTMLImageElement[]>([])

  // 提前把全部 Hero 大图加载 + 解码好(不是等切换那一刻才去下载)
  useEffect(() => {
    const imgs: HTMLImageElement[] = []
    for (const h of heroes) {
      const src = heroBackdrop(api, h)
      if (!src) continue
      const im = new Image()
      im.decoding = 'async'
      im.src = src
      void im.decode?.().catch(() => {})
      imgs.push(im)
    }
    preloadedRef.current = imgs
  }, [heroes, api])

  // 切换:所有图层常驻 DOM,只切 active 类,由 CSS opacity 完成交叉淡入
  const show = useCallback((next: number) => {
    if (next === idxRef.current || next < 0 || next >= heroes.length) return
    idxRef.current = next
    setIdx(next)
  }, [heroes.length])

  // 自动轮换:16s 一次;页面在后台时跳过,回来不补跳
  useEffect(() => {
    if (heroes.length < 2) return
    const t = window.setInterval(() => {
      if (document.hidden) return
      show((idxRef.current + 1) % heroes.length)
    }, HERO_INTERVAL)
    return () => window.clearInterval(t)
  }, [heroes.length, show])

  const hero = heroes[idx]
  if (!hero) return null

  const img = heroBackdrop(api, hero)
  const heroTitle = hero.Type === 'Episode' && hero.SeriesName ? hero.SeriesName : hero.Name
  const heroMeta = [
    hero.ProductionYear ?? '',
    ...(hero.Genres?.slice(0, 2) ?? []),
    hero.CommunityRating ? `★ ${hero.CommunityRating.toFixed(1)}` : '',
  ].filter(Boolean)
  const heroAction = `/item/${hero.Id}`

  return (
    <>
      {/* 环境光:当前大图的高斯模糊副本,固定铺满整页底层 —— 让画面延伸进整个背景,而不是一张孤立图片 */}
      {img && <div className="home-ambient" style={{ backgroundImage: `url(${img})`, opacity: 0.5 }} aria-hidden />}

      <div className="hero">
        {heroes.map((h, i) => {
          const src = heroBackdrop(api, h)
          return src ? (
            <div
              key={h.Id}
              className={`hero-bg ${i === idx ? 'active' : ''}`}
              style={{ backgroundImage: `url(${src})` }}
            />
          ) : null
        })}
        <div className="hero-shade" />
        <div className="hero-content" key={`t-${idx}`}>
          <div className="hero-badges">
            <span className="badge green">DirectPlay 原画直连</span>
            {heroMeta.map((m, i) => <span key={i} className="badge">{m}</span>)}
            <span className="badge accent">字幕前端渲染</span>
          </div>
          <h1 className="hero-title">{heroTitle}</h1>
          {hero.Overview && <p className="hero-overview">{hero.Overview}</p>}
          <div className="hero-actions">
            <button className="hero-cta" onClick={() => navigate(heroAction)}>▶ 立即播放</button>
            <button className="hero-sub" onClick={() => navigate(heroAction)}>影片详情 / 切线路</button>
          </div>
        </div>
        {heroes.length > 1 && (
          <div className="hero-picker">
            {heroes.map((h, i) => (
              <button
                key={h.Id}
                className={`hero-thumb ${i === idx ? 'active' : ''}`}
                style={{ backgroundImage: `url(${heroThumbImg(api, h)})` }}
                onClick={() => show(i)}
                aria-label={h.Name}
              />
            ))}
          </div>
        )}
      </div>
    </>
  )
}

interface ViewRow {
  view: BaseItem
  items: BaseItem[]
  total: number
}

/** 银河无边界首页:Hero 轮播 + 继续观看 + 各媒体库海报行(自己的库) */
export default function Home() {
  const { api } = useApp()
  const navigate = useNavigate()
  const [resume, setResume] = useState<BaseItem[]>([])
  const [views, setViews] = useState<BaseItem[]>([])
  const [viewRows, setViewRows] = useState<ViewRow[]>([])
  const [error, setError] = useState('')
  const [heroes, setHeroes] = useState<BaseItem[]>([])

  useEffect(() => {
    let cancelled = false
    Promise.all([api.resumeItems(), api.latestItems(), api.views()])
      .then(async ([r, l, v]) => {
        if (cancelled) return
        setResume(r)
        setViews(v)
        // 推荐位:从「动漫推荐」库随机抽几部，优先选真正有横版 Backdrop 大图的番剧，
        // 避免竖版 Primary 海报被宽屏拉伸裁切出大面积纯黑/畸变；不足 5 部再用带 Primary 的补位。
        let pool: BaseItem[] = []
        const recView = v.find((x) => (x.Name ?? '').includes('推荐'))
        if (recView) {
          try {
            const r2 = await api.libraryItems(recView.Id, 0, 40, undefined, 'random')
            if (cancelled) return
            const withBackdrop = r2.Items.filter((it) => (it.BackdropImageTags?.length ?? 0) > 0)
            const primaryOnly = r2.Items.filter(
              (it) => !(it.BackdropImageTags?.length ?? 0) && Boolean(it.ImageTags?.Primary),
            )
            pool = [...withBackdrop, ...primaryOnly]
          } catch {
            /* 拉取失败走兜底 */
          }
        }
        if (cancelled) return
        const fallbackRaw = [...r.slice(0, 4), ...l.slice(0, 8)]
        const fallbackOrdered = [
          ...fallbackRaw.filter((it) => (it.BackdropImageTags?.length ?? 0) > 0),
          ...fallbackRaw.filter((it) => !(it.BackdropImageTags?.length ?? 0)),
        ]
        setHeroes(
          pool.length > 0
            ? pool.slice(0, 5)
            : fallbackOrdered.slice(0, 5),
        )
        const rows = await Promise.all(
          v.map(async (view): Promise<ViewRow> => {
            try {
              const r2 = await api.libraryItems(view.Id, 0, 20, undefined, 'latest')
              return { view, items: r2.Items, total: r2.TotalRecordCount }
            } catch {
              return { view, items: [], total: 0 }
            }
          }),
        )
        if (cancelled) return
        setViewRows(rows.filter((x) => x.items.length > 0))
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      })
    return () => { cancelled = true }
  }, [api])

  if (error) return <div className="page-error">加载失败:{error}</div>

  return (
    <div className="home-page">
      {heroes.length > 0 && <HeroBanner heroes={heroes} api={api} />}

      {resume.length > 0 && (
        <section>
          <div className="section-head">
            <h2>继续观看 <span className="count">{resume.length}</span></h2>
          </div>
          <div className="poster-row">
            {resume.map((it) => {
              const img = it.ImageTags?.Primary
                ? api.imageUrl(it.Id, 'Primary', 560)
                : it.SeriesId
                  ? api.imageUrl(it.SeriesId, 'Primary', 560)
                  : ''
              const total = it.RunTimeTicks ?? 0
              const pos = it.UserData?.PlaybackPositionTicks ?? 0
              const pct = total > 0 ? Math.min(100, (pos / total) * 100) : 0
              const remain = fmtRemain(pos, total)
              const title = it.Type === 'Episode' && it.SeriesName ? it.SeriesName : it.Name
              const sub =
                it.Type === 'Episode'
                  ? `S${it.ParentIndexNumber ?? '?'}E${it.IndexNumber ?? '?'} ${it.Name}`
                  : [it.ProductionYear ?? '', it.Type === 'Movie' ? '电影' : ''].filter(Boolean).join(' · ')
              const openResumeItem = () => {
                const lastRoute = loadLastRoute()
                if (lastRoute?.srv) {
                  const sid = createPlaySession({
                    itemId: it.Id,
                    mode: 'direct',
                    srv: lastRoute.srv,
                    routeName: lastRoute.routeName,
                  })
                  navigate(`/play/${it.Id}?session=${sid}`)
                } else {
                  navigate(`/play/${it.Id}`)
                }
              }
              return (
                <div key={it.Id} className="resume-card" onClick={openResumeItem}>
                  <div className="resume-thumb">
                    {img ? <img loading="lazy" src={img} alt={it.Name} /> : <div className="poster-fallback gradient"><span className="fallback-char">{(it.SeriesName ?? it.Name).slice(0, 1)}</span></div>}
                    <div className="resume-scrim" />
                    <span className="resume-play">▶</span>
                    {remain && <span className="resume-remain">剩 {remain}</span>}
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                  <div className="resume-title" title={title}>{title}</div>
                  <div className="resume-sub">
                    {sub}
                    {pct > 0 && <span className="resume-pct"> · 已看 {Math.round(pct)}%</span>}
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {viewRows.map((row) => (
        <section key={row.view.Id}>
          <div className="section-head">
            <h2>{cleanLibraryName(row.view.Name)} <span className="count">{row.total}</span></h2>
            <button className="see-all" onClick={() => navigate(`/library/${row.view.Id}`)}>查看全部 ›</button>
          </div>
          <div className="poster-row">
            {row.items.map((it) => (
              <PosterCard key={it.Id} item={it} width={184} />
            ))}
          </div>
        </section>
      ))}

    </div>
  )
}
