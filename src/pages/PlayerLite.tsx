/**
 * 官方文档复刻版播放页(libmedia AVPlayer 标准集成)。
 *
 * 按 https://zhaohappy.github.io/libmedia/docs 的官方用法实现:
 * - AVPlayer 构造:container + wasmBaseUrl(自托管 public/wasm,不依赖 jsdelivr CDN)
 * - load(url, LoadOptions):ext / maxProbeDuration / ioLoaderOptions(preload、重试)
 *   / externalSubtitles(官方外挂字幕接口,Emby 提取的字幕以 File 装载)
 * - 生命周期事件:LOADED → 续播定位 + play;PAUSED/PLAYED;ENDED → 看完 + 下一集
 * - MSE → WebCodecs 硬解 → WASM 软解 的降级为 libmedia 内部官方行为
 * - 内嵌字幕由 libmedia 内置渲染器绘制(MKV 内嵌字体官方内部处理)
 *
 * Emby 胶水(保留):直连决策(含 TrueHD 音频兜底 remux)、续播、进度上报、下一集。
 * 适配层(保留):AAC 声道修复 + 音轨优选(findBestStream,纯 AVPlayer 完整透传该选项)、
 * 视频/音频停滞看门狗、键盘操作。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { CAN_STREAM_RENDER, HAS_REAL_WEBGL } from '../player/wasmShim'
import AVPlayer, { Events } from '@libmedia/avplayer'
import { AVCodecID } from '@libmedia/avutil/enum'
import { useApp } from '../state'
import { createPlaySession, loadPlaySession } from '../player/session'
import { markWebCodecsUnsupported, probeWebCodecsVideoSupport } from '../player/codecProbe'
import type { BaseItem, MediaSource, MediaStream } from '../api/types'
import { buildDeviceProfile } from '../player/deviceProfile'
import { resolvePlayback, type ResolvedDirectPlay } from '../player/playbackResolver'
import {
  isAudioCodecLocallyDecodable,
  libAudioStreamMatchesDescriptor,
  normalizeCodecName,
} from '../player/playbackPolicy'
import {
  fetchSubtitleText,
  parseFixedAssCues,
  toFixedFormatAss,
  getBilingualStripPref,
  setBilingualStripPref,
  getSubtitleSizePref,
  setSubtitleSizePref,
  type FixedAssCue,
  type SubtitleSizePreset,
} from '../player/subtitles'
import { registerFontFaces } from '../player/fonts'
import { attachMobileGestures } from '../player/mobileTouch'
import { MemoryCacheIOLoader, pickMemoryCacheBudget } from '../player/cacheIoLoader'
import { probeRangeSupport } from '../player/rangeValidation'
import { SeekController } from '../player/SeekController'
import { destroyPlayerAndRelease } from '../player/avplayerCleanup'
import {
  isBitmapSubtitleCodec,
  isSubtitleCodecSupportedByKernel,
  selectSubtitleChecked,
  type SubtitlePlayerLike,
} from '../player/subtitleSupport'
import { PgsDecoder, renderPgsToCanvas } from '../player/pgsDecoder'

const WASM_BASE = new URL(import.meta.env.BASE_URL, location.href).href

/** 长按/按住快进键的临时倍速(松手恢复原速,设计稿为 3×) */
const TEMP_RATE = 3

/** 网络速率显示:小于 1MB/s 用 KB/s,避免低速时一直是 0.0 MB/s */
function formatRateText(bps: number): string {
  const val = Number.isFinite(bps) && bps > 0 ? bps : 0
  return val >= 1024 * 1024
    ? `↓ ${(val / 1024 / 1024).toFixed(2)} MB/s`
    : `↓ ${Math.round(val / 1024)} KB/s`
}

/** 字幕偏好签名:用于判断某条轨已装载的内核流是否对应当前「双语/仅中文 + 字号」 */
const subPrefSig = (strip: boolean, size: SubtitleSizePreset) => `${strip ? '1' : '0'}|${size}`

/** 控制栏 SVG 图标(B 站风格线性,替代字符/emoji,跨平台渲染一致) */
const I = {
  play: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72c0 .8.87 1.3 1.56.88l10.5-6.86a1.05 1.05 0 0 0 0-1.76L9.56 4.26A1.04 1.04 0 0 0 8 5.14z" /></svg>
  ),
  pause: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" /></svg>
  ),
  prevEp: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z" /></svg>
  ),
  nextEp: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" /></svg>
  ),
  episodes: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <circle cx="4" cy="6" r="1" fill="currentColor" />
      <circle cx="4" cy="12" r="1" fill="currentColor" />
      <circle cx="4" cy="18" r="1" fill="currentColor" />
    </svg>
  ),
  back10: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M11 19l-9-7 9-7v14z" />
      <path d="M22 19l-9-7 9-7v14z" />
    </svg>
  ),
  fwd10: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13 5l9 7-9 7V5z" />
      <path d="M2 5l9 7-9 7V5z" />
    </svg>
  ),
  sub: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="4" width="20" height="16" rx="3" />
      <path d="M7 15h4M15 15h2M7 11h2M13 11h4" />
    </svg>
  ),
  audio: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 18V5l12-2v13" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="16" r="3" />
    </svg>
  ),
  speed: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 14l4-4" />
      <path d="M3.34 19a10 10 0 1 1 17.32 0" />
    </svg>
  ),
  vol: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" /></svg>
  ),
  volOff: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.8 8.8 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z" /></svg>
  ),
  more: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" /></svg>
  ),
  fs: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" /></svg>
  ),
}

/** 错误浮层:vanilla DOM 直挂 body,React 树崩溃也能显示;msg 前缀区分来源 */
function reportFatal(msg: string) {
  try {
    let box = document.getElementById('ewp-fatal')
    if (!box) {
      box = document.createElement('div')
      box.id = 'ewp-fatal'
      box.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:99999;background:rgba(40,10,16,0.94);color:#ffb4c4;border:1px solid rgba(255,107,157,0.4);border-radius:10px;padding:10px 12px;font-size:12px;line-height:1.5;word-break:break-all;max-height:40vh;overflow:auto'
      const copy = document.createElement('button')
      copy.textContent = '复制错误'
      copy.style.cssText = 'margin-top:6px;padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.25);background:transparent;color:#fff;font-size:12px'
      copy.onclick = () => { navigator.clipboard?.writeText(box?.dataset.msg ?? msg).catch(() => {}) }
      box.appendChild(copy)
      document.body.appendChild(box)
    }
    box.dataset.msg = msg
    const text = document.createElement('div')
    text.textContent = msg
    box.insertBefore(text, box.firstChild)
    while (box.children.length > 7) box.removeChild(box.children[box.children.length - 2])
  } catch { /* ignore */ }
}

/** 视频 wasm 软解解码器实际拉取记录:拉取过 = 软解,没拉取 = WebCodecs 硬解 */
const WASM_VDEC_USED = new Set<number>()

/** 编码名 → AVCodecID(用于判断视频是否走了 wasm 软解) */
const VIDEO_CODEC_ID: Record<string, number> = {
  h264: AVCodecID.AV_CODEC_ID_H264,
  hevc: AVCodecID.AV_CODEC_ID_HEVC,
  h265: AVCodecID.AV_CODEC_ID_HEVC,
  av1: AVCodecID.AV_CODEC_ID_AV1,
  vp8: AVCodecID.AV_CODEC_ID_VP8,
  vp9: AVCodecID.AV_CODEC_ID_VP9,
  mpeg2video: AVCodecID.AV_CODEC_ID_MPEG2VIDEO,
  mpeg4: AVCodecID.AV_CODEC_ID_MPEG4,
}
const VIDEO_CODEC_IDS = new Set(Object.values(VIDEO_CODEC_ID))

const PGS_SIZE_SCALE: Record<SubtitleSizePreset, number> = {
  sm: 0.85,
  md: 1,
  lg: 1.15,
}

/** 音频编码 → AVCodecID(Emby MediaStream.Index 与 libmedia stream.index 映射失败时的兜底匹配) */
const AUDIO_CODEC_ID: Record<string, number> = {
  aac: AVCodecID.AV_CODEC_ID_AAC,
  mp3: AVCodecID.AV_CODEC_ID_MP3,
  flac: AVCodecID.AV_CODEC_ID_FLAC,
  opus: AVCodecID.AV_CODEC_ID_OPUS,
  vorbis: AVCodecID.AV_CODEC_ID_VORBIS,
  ac3: AVCodecID.AV_CODEC_ID_AC3,
  eac3: AVCodecID.AV_CODEC_ID_EAC3,
  dts: AVCodecID.AV_CODEC_ID_DTS,
  dca: AVCodecID.AV_CODEC_ID_DTS,
  pcm_bluray: AVCodecID.AV_CODEC_ID_PCM_BLURAY,
  pcm_s24le: AVCodecID.AV_CODEC_ID_PCM_S24LE,
}

/** 各声道数的标准布局掩码(ffmpeg av_channel_layout_default 同款) */
const CHANNEL_DEFAULT_MASK: Record<number, bigint> = {
  1: 0x4n, 2: 0x3n, 3: 0xBn, 4: 0x107n, 5: 0x37n, 6: 0x3Fn, 7: 0x70Fn, 8: 0x63Fn,
}

interface SrcInfo {
  url: string
  /** 严格零转码:只允许 Direct Play 的原始文件流 */
  kind: 'direct'
  ext?: string
}

export default function PlayerLite() {
  const navigate = useNavigate()
  const { id: itemId = '' } = useParams<{ id: string }>()
  const [searchParams] = useSearchParams()
  const { api: sharedApi } = useApp()

  // 备用线路:详情页"备用线路"按钮把反代地址写进播放会话,这里克隆 api
  // 让播放链路所有请求(PlaybackInfo/媒体流/字幕/进度)都走该反代
  const { viaMirror, sessionMsId, sessionSubIndex, sessionRouteName } = useMemo(() => {
    const sid = searchParams.get('session')
    const sess = sid ? loadPlaySession(sid) : null
    return {
      viaMirror: sess?.srv ?? '',
      sessionMsId: sess?.msId ?? '',
      sessionSubIndex: sess?.subIndex ?? null,
      sessionRouteName: Array.from((sess?.routeName ?? '').trim()).slice(0, 4).join(''),
    }
  }, [searchParams])
  const api = useMemo(
    () => (viaMirror ? sharedApi.withServer(viaMirror) : sharedApi),
    [sharedApi, viaMirror],
  )

  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const playerRef = useRef<AVPlayer | null>(null)
  const msRef = useRef<MediaSource | null>(null)
  const playSessionRef = useRef<string | undefined>(undefined)
  const startedRef = useRef(false)
  const pausedRef = useRef(false)
  // 当前解析出的本地可解码音轨(Emby Index + codec + channels + language/title);与 findBestStream 共用同一份选择
  const selectedAudioRef = useRef<{
    index?: number
    codec?: string
    channels?: number
    language?: string
    title?: string
  } | null>(null)
  // 严格模式找不到可本地解码音轨且用户选择无声播放时为 true
  const audioSilentRef = useRef(false)
  const srcRef = useRef<SrcInfo | null>(null)
  const extSubsPRef = useRef<Promise<Array<{ source: File; lang?: string; title?: string; embyIndex: number }>> | null>(null)
  const extSubsLoadedRef = useRef<Array<{ source: File; lang?: string; title?: string; embyIndex: number }>>([])
  const readyAtRef = useRef(0)
  // 触屏设备:视频区单击 = 呼出控制栏(桌面单击 = 暂停)
  const coarsePointerRef = useRef(typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches)
  const lastUiTickRef = useRef(0)
  const vDeadCountRef = useRef(0)
  // 音频存活以内核事件为准(FIRST_AUDIO_RENDERED);帧率统计在 wasm 模式恒为 0,不可作依据
  const audioAliveRef = useRef(false)
  // 续播目标秒数(>0 时生效);在首帧渲染后应用,规避 LOADED 瞬间 seek 静默失败
  const resumeSecRef = useRef(0)
  // 音频上下文被挂起而暂停时的位置(恢复后重锚,防音频时钟把播放拽回 0)
  const suspendPosRef = useRef(0)
  // 播放后若 AudioContext 被自动播放策略挂起 → 主动暂停,等用户手势再续(否则音频时钟会把播放拽回 0)
  const smartPlay = useCallback(() => {
    const p = playerRef.current
    if (!p) return
    void p.play().catch((err) => {
      console.warn('[player] play() 异常:', err)
    })
    // MediaStream 兜底模式:同步启动承载视频流的 <video>(等 srcObject 挂上轨道后再 play)
    const sv = streamVideoRef.current
    if (sv && sv.srcObject && sv.paused) void sv.play().catch(() => {})
    window.setTimeout(() => {
      try {
        // 无声播放模式没有音频轨,AudioContext 挂起不应触发暂停/音频恢复提示
        if (audioSilentRef.current) return
        const AP = AVPlayer as unknown as { isAudioContextSuspended?: () => boolean }
        if (AP.isAudioContextSuspended?.()) {
          suspendPosRef.current = Number(p.currentTime ?? 0) / 1000
          p.pause()
          setAudioDead(true)
        }
      } catch { /* ignore */ }
    }, 800)
  }, [])
  // 设备自适应:默认 wasm(规格 §6),检测到 wasm 撑不住(解封装失败/帧率过低/反复无渲染)的设备升级 MSE
  const useMseRef = useRef(false)
  const demuxErrCountRef = useRef(0)
  const lowFpsTicksRef = useRef(0)
  const vDeadReloadCountRef = useRef(0)
  // escalateToMSE 在后方定义,经由 ref 转发给更早绑定的事件处理器
  const escalateRef = useRef<(reason: string) => void>(() => {})
  // 本次点击用于恢复声音(刷新后 AudioContext 被挂起)时,抑制其播放/暂停切换
  const audioRecoveringRef = useRef(false)
  // 方向锁定失败(部分安卓内核在全屏切换中会 cancel lock)→ CSS 旋转 90° 模拟横屏(B 站同款兜底)
  const [forceLandscape, setForceLandscape] = useState(false)
  const orientRetryRef = useRef<number[]>([])
  const [gotFirstFrame, setGotFirstFrame] = useState(false)
  const gotFirstFrameRef = useRef(false)
  useEffect(() => { gotFirstFrameRef.current = gotFirstFrame }, [gotFirstFrame])
  // 刷新后自动播放策略会挂起 AudioContext(视频 canvas 照走、无声):需要用户手势恢复
  const [audioDead, setAudioDead] = useState(false)
  const [seekFlash, setSeekFlash] = useState<{ side: 'l' | 'r' } | null>(null)
  const flashTimerRef = useRef<number | undefined>(undefined)
  const flashSeek = useCallback((side: 'l' | 'r') => {
    setSeekFlash({ side })
    if (flashTimerRef.current) window.clearTimeout(flashTimerRef.current)
    flashTimerRef.current = window.setTimeout(() => setSeekFlash(null), 620)
  }, [])

  const [item, setItem] = useState<BaseItem | null>(null)
  const itemRef = useRef<BaseItem | null>(null)
  useEffect(() => { itemRef.current = item }, [item])
  // 上一集 / 下一集 + 选集列表(按当前 Series + Season 列表计算)
  const [epNav, setEpNav] = useState<{ prev?: string; next?: string }>({})
  const [seasonEpisodes, setSeasonEpisodes] = useState<BaseItem[]>([])
  useEffect(() => {
    let cancelled = false
    setEpNav({})
    setSeasonEpisodes([])
    const curItem = item
    if (!curItem || curItem.Type !== 'Episode' || !curItem.SeriesId || !curItem.SeasonId) return
    ;(async () => {
      try {
        const eps = await api.episodes(curItem.SeriesId!, curItem.SeasonId!)
        if (cancelled) return
        setSeasonEpisodes(eps)
        const idx = eps.findIndex((x) => x.Id === curItem.Id)
        if (idx < 0) return
        setEpNav({
          prev: idx > 0 ? eps[idx - 1].Id : undefined,
          next: idx < eps.length - 1 ? eps[idx + 1].Id : undefined,
        })
      } catch { /* ignore */ }
    })()
    return () => { cancelled = true }
  }, [api, item])
  const hasPrevEp = Boolean(epNav.prev)
  const hasNextEp = Boolean(epNav.next)
  const navigateToEpisode = useCallback((nextId: string) => {
    if (viaMirror || sessionRouteName) {
      const sid = createPlaySession({
        itemId: nextId,
        mode: 'direct',
        srv: viaMirror || undefined,
        routeName: sessionRouteName || undefined,
      })
      navigate(`/play/${nextId}?session=${sid}`)
      return
    }
    navigate(`/play/${nextId}`)
  }, [navigate, viaMirror, sessionRouteName])
  const goPrevEp = useCallback(() => { if (epNav.prev) navigateToEpisode(epNav.prev) }, [epNav.prev, navigateToEpisode])
  const goNextEp = useCallback(() => { if (epNav.next) navigateToEpisode(epNav.next) }, [epNav.next, navigateToEpisode])
  /** 返回当前影片/番剧的详情页(剧集分集跳 SeriesId 详情页，电影/单集跳自身详情页，信息未就绪时退回 navigate(-1)) */
  const goToDetail = useCallback(() => {
    const curItem = itemRef.current
    const detailId =
      curItem?.Type === 'Episode' && curItem.SeriesId
        ? curItem.SeriesId
        : curItem?.Id || itemId
    if (detailId) navigate(`/item/${detailId}`)
    else navigate(-1)
  }, [navigate, itemId])
  const [src, setSrc] = useState<SrcInfo | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errText, setErrText] = useState('')
  // 严格零转码:没有可本地解码音轨但视频可播时,错误页提供“无声播放”选项
  const [silentOffer, setSilentOffer] = useState(false)
  const silentStarterRef = useRef<(() => void) | null>(null)
  // 自动切换音轨/无声播放等提示
  const [playbackNotice, setPlaybackNotice] = useState('')
  // Range 缓存不可用/历史预取停用/媒体版本变化等加载器提示
  const [loaderNotice, setLoaderNotice] = useState('')
  // 字幕轨不支持/选择失败等提示
  const [subtitleNotice, setSubtitleNotice] = useState('')
  // 运行时 Range 校验失败后,该 URL 改用 libmedia 内置加载器(不写分块缓存)
  const [rangeFallbackUrl, setRangeFallbackUrl] = useState<string | null>(null)
  // 无 WebGL 兜底:MediaStream 容器渲染(MediaStreamTrackGenerator → <video srcObject>)
  const mediaStreamRef = useRef<InstanceType<typeof globalThis.MediaStream> | null>(null)
  const streamVideoRef = useRef<HTMLVideoElement | null>(null)
  const streamAttachCleanupRef = useRef<(() => void) | null>(null)
  const subOverlayRef = useRef<HTMLDivElement | null>(null)
  const fallbackSubCuesRef = useRef<FixedAssCue[]>([])
  // PGS 位图字幕纯客户端解码器 + Canvas overlay
  const pgsCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const pgsDecoderRef = useRef<PgsDecoder | null>(null)
  const pgsActiveRef = useRef(false)
  const [pgsActive, setPgsActive] = useState(false)
  const textSubTracksMetaRef = useRef<MediaStream[]>([])
  // 字幕 HTTP 接口是否被 CORS/网络拦截：触发后立即止损不再遍历刷请求，改走 MKV/MP4 内嵌文本字幕轨兜底
  const subHttpBlockedRef = useRef(false)
  const [stage, setStage] = useState(() => (viaMirror ? '正在建立播放链路(备用线路)…' : '正在建立播放链路…'))
  const [badge, setBadge] = useState('')
  // 控制栏状态
  const [paused, setPaused] = useState(false)
  const [cur, setCur] = useState(0)
  const curRef = useRef(0)
  useEffect(() => { curRef.current = cur }, [cur])
  const [dur, setDur] = useState(0)
  const durRef = useRef(0)
  useEffect(() => { durRef.current = dur }, [dur])
  const [volume, setVolume] = useState(() => Number(localStorage.getItem('ewp/volume') ?? 1) || 1)
  const volumeRef = useRef(volume)
  useEffect(() => { volumeRef.current = volume }, [volume])
  const [muted, setMuted] = useState(false)
  const mutedRef = useRef(false)
  useEffect(() => { mutedRef.current = muted }, [muted])
  const [rate, setRate] = useState(1)
  const rateRef = useRef(1)
  // 按住快进键/长按屏幕的临时倍速状态(设计稿:3.0x 倍速快进中 »)
  const [boost, setBoost] = useState(false)
  const boostRef = useRef(false)
  const preBoostRateRef = useRef(1)
  // 快进键长按判定(≥350ms 进入 3x,抬起恢复;短按仍 +10s)
  const fwdHoldTimerRef = useRef<number | undefined>(undefined)
  const fwdHeldRef = useRef(false)
  const [subOn, setSubOn] = useState(true)
  const [stripBilingual, setStripBilingual] = useState(() => getBilingualStripPref())
  const [subSize, setSubSize] = useState<SubtitleSizePreset>(() => getSubtitleSizePref())
  // 原始文本字幕缓存(用于「字」菜单里双语/仅中文、字号三档热切换时重新生成固定格式 ASS)
  const rawSubsRef = useRef<Array<{ raw: string; lang: string; title: string; embyIndex: number; resX: number; resY: number; sig?: string }>>([])
  // 文本字幕按需加载去重:快速重复点击同一条未缓存字幕轨时复用同一请求,避免重复下载/装载
  const textSubInflightRef = useRef<Map<number, Promise<{ source: File; lang: string; title: string; embyIndex: number } | null>>>(new Map())
  // 字幕轨选择(UHD 式):文本轨按需加载 + 内核支持时同时列出 PGS 位图字幕轨
  const [subMenuTracks, setSubMenuTracks] = useState<Array<{ embyIndex: number; label: string; isBitmap?: boolean }>>([])
  const [selectedSubEmby, setSelectedSubEmby] = useState<number | null>(null)
  const preferredSubEmbyRef = useRef(0)
  // 通道升级计数:变更触发 init effect 完整重新 resolve
  const [resolveNonce, setResolveNonce] = useState(0)
  // hardReload 恢复计数:触发位图字幕(PGS)等 effect 重新检查挂载
  const [reloadNonce, setReloadNonce] = useState(0)
  const extSubStreamIdOfRef = useRef<Map<number, number>>(new Map())
  // 已装载的 (embyIndex|strip|size) → 内核 streamId 缓存，避免热切换字号/双语时重复堆积外挂任务
  const extSubVariantIdRef = useRef<Map<string, number>>(new Map())
  const [showControls, setShowControls] = useState(true)
  const [openMenu, setOpenMenu] = useState<'ep' | 'audio' | 'speed' | 'sub' | 'more' | null>(null)
  const [audioTracks, setAudioTracks] = useState<Array<{ id: number; label: string }>>([])
  const [selectedAudioId, setSelectedAudioId] = useState(-1)
  // 播放链路统计(打开后长久保活,seek/拖动不影响)
  const [diagOpen, setDiagOpen] = useState(false)
  // 实时视频流吞吐(右上角状态区,不依赖统计面板是否打开)
  const [liveRateText, setLiveRateText] = useState('↓ 0 KB/s')
  // 缓存/下载进度百分比(0-1000),用于进度条上的浅色缓存条(内置拉流回退路径)
  const [bufPct, setBufPct] = useState(0)
  // 内存缓存 loader 的缓存区间(千分比),可同时显示多段缓存
  // 已缓存区间(百分比 0..100，保留两位小数避免大文件小分块被四舍五入抹掉)
  const [cacheSegs, setCacheSegs] = useState<Array<{ l: number; w: number }>>([])
  const [diag, setDiag] = useState<{
    container: string
    vCount: number
    aCount: number
    sCount: number
    vCodec: string
    width: number
    height: number
    fps: number
    aCodec: string
    aCh: number
    aDec: number
    aRen: number
    mbps: string
    vMbps: string
    aMbps: string
    pipeline: 'MSE' | 'WASM'
    dropped: number
    decodeLabel: string
  } | null>(null)
  // 进度条拖动状态:拖动中显示预览位置,提交后锁定直到播放追上(不回跳)
  const [seekDragging, setSeekDragging] = useState(false)
  const [seekPreview, setSeekPreview] = useState(0)
  // 续播校验定时器:用户一旦主动 seek 就取消,避免旧续播目标的补 seek 与用户 seek 并发
  const resumeVerifyTimerRef = useRef<number | null>(null)
  const bitrateHistRef = useRef<number[]>([])
  const rxPrevRef = useRef<{ bytes: number; t: number } | null>(null)
  const liveRxRef = useRef<{
    samples: Array<{ bytes: number; t: number }>
    lastActiveBps: number
    lastActiveAt: number
    loader?: MemoryCacheIOLoader | null
  } | null>(null)
  // 最近一次有效锚定(时间秒 <-> 文件字节偏移):seek 瞬间 currentTime 与 posByte 可能短暂失步，
  // 用上一次可信锚点或线性估算兜底，避免缓存条在 seek 后突然消失或错位。
  const cacheAnchorRef = useRef<{ sec: number; byte: number } | null>(null)
  const cacheLoaderRef = useRef<MemoryCacheIOLoader | null>(null)
  const bufBaseBytesRef = useRef(0)
  const bufBaseSecRef = useRef(0)
  const hideTimerRef = useRef<number | null>(null)
  const shellRef = useRef<HTMLDivElement | null>(null)
  const reloadingRef = useRef(false)
  const hardReloadRef = useRef<(atSec: number) => Promise<void>>(async () => {})
  // Edge 硬解失败回退 WASM 后 libmedia 会等待下一个关键帧；若解码计数停滞且始终无首帧，
  // 触发一次定位 seek 让解封装器立刻给出目标附近关键帧，避免等待整个 GOP(可达 10~30s+)。
  const firstFrameRecoveryRef = useRef<{ tried: boolean; lastDec: number; lastChangeAt: number }>({
    tried: false,
    lastDec: -1,
    lastChangeAt: 0,
  })

  const profile = useMemo(() => buildDeviceProfile(), [])

  // seek 状态机:串行化 libmedia.seek、合并连点/拖动、维护 UI 锁定与续播校验时间
  const seekCtl = useMemo(() => new SeekController({
    getPlayer: () => playerRef.current,
    getDuration: () => {
      const p = playerRef.current
      try {
        const gd = Number(p?.getDuration?.() ?? 0) / 1000
        if (Number.isFinite(gd) && gd > 0) return gd
      } catch { /* ignore */ }
      return durRef.current > 0 ? durRef.current : 0
    },
    isReloading: () => reloadingRef.current,
    clearResumeVerify: () => {
      if (resumeVerifyTimerRef.current) {
        window.clearTimeout(resumeVerifyTimerRef.current)
        resumeVerifyTimerRef.current = null
      }
    },
    onTargetPreview: (sec) => setCur(sec),
    onBufferBase: (sec) => {
      try {
        const st = playerRef.current?.getStats?.() as { bufferReceiveBytes?: unknown } | undefined
        bufBaseBytesRef.current = Number(st?.bufferReceiveBytes ?? 0)
        bufBaseSecRef.current = sec
      } catch { /* ignore */ }
    },
    onSettled: (actualSec) => {
      if (actualSec !== null) setCur(actualSec)
    },
  }), [])

  // ---------- MSE video 元素铺满监护(移回渲染面 + 内联样式) ----------
  useEffect(() => {
    if (status !== 'ready') return
    let n = 0
    const t = setInterval(() => {
      const surface = surfaceRef.current
      const v = document.querySelector('.ui-player-page video') as HTMLVideoElement | null
      if (!v || !surface) return
      if (v.parentElement !== surface) surface.appendChild(v)
      if (v.style.position !== 'absolute' || v.style.width !== '100%' || v.style.objectFit !== 'contain') {
        v.style.position = 'absolute'
        v.style.inset = '0'
        v.style.width = '100%'
        v.style.height = '100%'
        v.style.objectFit = 'contain'
        v.style.background = '#000'
      }
      n += 1
      if (n >= 15) window.clearInterval(t)
    }, 1000)
    return () => window.clearInterval(t)
  }, [status])

  // ---------- 字幕准备:按需加载 Emby 文本字幕 → 官方 externalSubtitles ----------
  const fetchAndBuildTextSub = useCallback(async (
    pick: MediaStream,
    ms: MediaSource,
  ): Promise<{ source: File; lang: string; title: string; embyIndex: number } | null> => {
    const inflight = textSubInflightRef.current.get(pick.Index)
    if (inflight) return inflight
    const task = (async (): Promise<{ source: File; lang: string; title: string; embyIndex: number } | null> => {
      const vStream = (ms.MediaStreams ?? []).find((x) => x.Type === 'Video')
      const resX = vStream?.Width || 1920
      const resY = vStream?.Height || 1080
      const initStrip = getBilingualStripPref()
      const initSize = getSubtitleSizePref()
      try {
        const raw = await fetchSubtitleText(
          api,
          { index: pick.Index, label: pick.DisplayTitle ?? '', codec: pick.Codec ?? '', isText: true, isGraphic: false, deliveryUrl: pick.DeliveryUrl },
          itemId,
          ms.Id,
        )
        const lang = pick.Language ?? pick.Codec ?? ''
        const title = pick.DisplayTitle ?? pick.Title ?? `字幕轨 ${pick.Index}`
        rawSubsRef.current = [
          ...rawSubsRef.current.filter((x) => x.embyIndex !== pick.Index),
          { raw, lang, title, embyIndex: pick.Index, resX, resY, sig: subPrefSig(initStrip, initSize) },
        ]
        // 固定格式:统一思源黑体/底部居中,按片源真实分辨率适配字号与边距;
        // 默认保留双语(日文原文小字在上、中文大字在下),可在「字」菜单实时切换与调字号
        const content = toFixedFormatAss(raw, resX, resY, { stripBilingual: initStrip, sizePreset: initSize })
        const file = new File([content], `subtitle-${pick.Index}.ass`, { type: 'text/plain;charset=utf-8' })
        console.info(`[subtitle] 按需提取(固定格式 ${resX}x${resY}):轨 ${pick.Index} ${pick.Codec} ${Math.round(content.length / 1024)}KB`)
        return { source: file, lang, title, embyIndex: pick.Index }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (/Failed to fetch|NetworkError|Load failed|CORS/i.test(msg)) {
          subHttpBlockedRef.current = true
        }
        console.warn('[subtitle] 轨道提取失败,跳过', pick.Index, e)
        return null
      }
    })()
    textSubInflightRef.current.set(pick.Index, task)
    try {
      return await task
    } finally {
      if (textSubInflightRef.current.get(pick.Index) === task) textSubInflightRef.current.delete(pick.Index)
    }
  }, [api, itemId])

  const prepareExternalSubs = useCallback(async (): Promise<Array<{ source: File; lang?: string; title?: string; embyIndex: number }>> => {
    const ms = msRef.current
    if (!ms) return []
    const allSubs = (ms.MediaStreams ?? []).filter((x) => x.Type === 'Subtitle')
    const picked = sessionSubIndex != null ? allSubs.find((x) => x.Index === sessionSubIndex) : undefined
    const pickedGraphic = Boolean(picked && isBitmapSubtitleCodec(picked.Codec))
    const text = allSubs.filter((x) => !isBitmapSubtitleCodec(x.Codec))
    textSubTracksMetaRef.current = text
    subHttpBlockedRef.current = false
    rawSubsRef.current = []
    fallbackSubCuesRef.current = []
    extSubStreamIdOfRef.current = new Map()
    extSubVariantIdRef.current = new Map()

    // 立即用元数据填充字幕菜单(文本轨 + 位图轨)，不发多余字幕网络请求
    setSubMenuTracks(
      allSubs.map((s) => ({
        embyIndex: s.Index,
        label: s.DisplayTitle ?? s.Title ?? `字幕轨 ${s.Index}`,
        isBitmap: isBitmapSubtitleCodec(s.Codec),
      })),
    )

    if (text.length === 0 || pickedGraphic) {
      preferredSubEmbyRef.current = -1
      return []
    }

    // 仅按需预加载起播目标的那 1 条默认文本轨，避免多轨片源全量下载/转码/建任务
    let best: MediaStream | undefined
    if (picked && !pickedGraphic) best = text.find((t) => t.Index === picked.Index)
    if (!best && !picked) {
      best =
        (ms.DefaultSubtitleStreamIndex != null
          ? text.find((t) => t.Index === ms.DefaultSubtitleStreamIndex)
          : undefined) ??
        text.find((t) => t.IsDefault) ??
        text.find((t) => (t.Language ?? '').toLowerCase().startsWith('zh')) ??
        text[0]
    }
    if (!best) best = text[0]
    preferredSubEmbyRef.current = best.Index
    const built = await fetchAndBuildTextSub(best, ms)
    if (built) return [built]
    // 若字幕接口被 CORS/网络拦截，立刻止损，不再遍历其余十多条字幕轨刷报错；
    // 后续 attachSubtitles() 会自动回退到 MKV/MP4 容器内嵌的 SRT/ASS 文本字幕轨。
    if (subHttpBlockedRef.current) {
      console.warn('[subtitle] 字幕 HTTP 接口被跨域/网络拦截，已中止其余外挂抓取并准备回退容器内嵌字幕')
      return []
    }
    // 非 CORS 失败(例如单轨 404/空内容)时，顺序回退尝试其余文本轨中的第一条可用轨
    for (const candidate of text) {
      if (candidate.Index === best.Index) continue
      const alt = await fetchAndBuildTextSub(candidate, ms)
      if (alt) {
        preferredSubEmbyRef.current = alt.embyIndex
        return [alt]
      }
      if (subHttpBlockedRef.current) {
        console.warn('[subtitle] 字幕 HTTP 接口被跨域/网络拦截，已中止剩余字幕轨尝试')
        break
      }
    }
    return []
  }, [sessionSubIndex, fetchAndBuildTextSub])

  // MediaStream 兜底模式没有 libmedia 内置字幕渲染器:从 rawSubsRef 生成固定 ASS 并解析为 DOM overlay cues
  const applyFallbackSubTrack = useCallback((
    embyIndex: number,
    strip = getBilingualStripPref(),
    size = getSubtitleSizePref(),
  ) => {
    const itemRaw = rawSubsRef.current.find((x) => x.embyIndex === embyIndex)
    if (!itemRaw) {
      fallbackSubCuesRef.current = []
      return
    }
    const content = toFixedFormatAss(itemRaw.raw, itemRaw.resX, itemRaw.resY, {
      stripBilingual: strip,
      sizePreset: size,
    })
    itemRaw.sig = subPrefSig(strip, size)
    fallbackSubCuesRef.current = parseFixedAssCues(content)
    console.info('[subtitle] 软渲染字幕解析:', embyIndex, fallbackSubCuesRef.current.length, '条')
  }, [])

  // 装载全部外挂字幕并捕获各自的内核流 id(逐个 diff),随后选中优先轨；
  // 若外挂 HTTP 拉取失败(如服务端未配字幕 CORS)，自动回退选择容器内嵌的 SRT/ASS 文本字幕流。
  const attachSubtitles = useCallback(async () => {
    const player = playerRef.current
    const subs = extSubsLoadedRef.current
    if (!player) return
    if (subs.length === 0) {
      if (CAN_STREAM_RENDER) return
      const wanted = preferredSubEmbyRef.current
      if (wanted < 0) return
      interface LibStreamLike { id: number; index?: number; mediaType?: string; codecparProxy?: { codecId?: unknown } }
      const streams = (player.getStreams?.() ?? []) as unknown as LibStreamLike[]
      const embeddedSubs = streams.filter(
        (x) =>
          String(x.mediaType ?? '').toLowerCase() === 'subtitle' &&
          isSubtitleCodecSupportedByKernel(player as unknown as SubtitlePlayerLike, x.codecparProxy?.codecId),
      )
      const target = embeddedSubs.find((s) => Number(s.index) === wanted) ?? embeddedSubs[0]
      if (!target) return
      const tryEmbedded = async () => {
        if (playerRef.current !== player) return
        const res = await selectSubtitleChecked(player as unknown as SubtitlePlayerLike, target.id)
        if (playerRef.current !== player) return
        if (res.ok) {
          player.setSubtitleEnable(true)
          const matchedIndex = Number(target.index)
          setSelectedSubEmby(Number.isFinite(matchedIndex) ? matchedIndex : wanted)
          setSubOn(true)
          setSubtitleNotice('')
          console.info(`[subtitle] 外挂字幕不可用，已自动回退容器内嵌文本字幕: 轨 ${target.index} (streamId=${target.id})`)
        }
      }
      ;[300, 900, 1800, 3000].forEach((d) => {
        window.setTimeout(() => { void tryEmbedded() }, d)
      })
      return
    }
    if (CAN_STREAM_RENDER) {
      const wanted = preferredSubEmbyRef.current
      applyFallbackSubTrack(wanted)
      setSelectedSubEmby(wanted >= 0 ? wanted : null)
      setSubOn(true)
      console.info(`[subtitle] 外挂字幕已装载(MediaStream 软渲染):${subs.length} 条,当前轨 ${wanted}`)
      return
    }
    const snapSubIds = () =>
      new Set(
        (player.getStreams?.() ?? [])
          .filter((x) => String((x as { mediaType?: string }).mediaType ?? '').toLowerCase() === 'subtitle')
          .map((x) => (x as { id: number }).id),
      )
    const idOf = new Map<number, number>()
    let known = snapSubIds()
    for (const s of subs) {
      try {
        await player.loadExternalSubtitle(s)
      } catch (err) {
        console.warn('[subtitle] 装载失败', err)
        continue
      }
      const nowIds = snapSubIds()
      for (const id of nowIds) {
        if (!known.has(id) && ![...idOf.values()].includes(id)) {
          idOf.set((s as { embyIndex: number }).embyIndex, id)
          break
        }
      }
      known = nowIds
    }
    extSubStreamIdOfRef.current = idOf
    const curSig = subPrefSig(getBilingualStripPref(), getSubtitleSizePref())
    const variantMap = new Map<string, number>()
    for (const [eIdx, sid] of idOf.entries()) {
      variantMap.set(`${eIdx}|${curSig}`, sid)
    }
    extSubVariantIdRef.current = variantMap
    const syncPreferred = async () => {
      if (playerRef.current !== player) return
      const wanted = preferredSubEmbyRef.current
      // 读最新映射:热切换双语/字号后会更新 extSubStreamIdOfRef,避免旧 idOf 覆盖新流
      const pid = extSubStreamIdOfRef.current.get(wanted)
      if (!pid) return
      // 播放器尚未进入 LOADED/PLAYING 等就绪态时跳过本次选轨，减少字幕渲染器未创建时的噪音
      const st = player.getStatus?.()
      if (!startedRef.current && (st === undefined || st < 4)) return
      const curId = Number(player.getSelectedSubtitleStreamId?.() ?? -1)
      if (curId !== pid) {
        const res = await selectSubtitleChecked(player as unknown as SubtitlePlayerLike, pid)
        if (playerRef.current !== player) return
        if (!res.ok) {
          console.warn('[subtitle] 自动选轨失败:', { embyIndex: wanted, streamId: pid, currentId: res.selectedId, reason: res.reason })
          return
        }
      }
      if (playerRef.current !== player) return
      setSelectedSubEmby(wanted)
      setSubtitleNotice('')
    }
    await syncPreferred()
    // 起播时 avplayer 会按内置默认字幕重建字幕渲染器,可能覆盖刚选的外挂轨(表现为字幕乱码/串轨);
    // 起播后短时间内多次把用户选择的轨对齐回来
    ;[200, 600, 1200, 2000, 3500].forEach((d) => {
      window.setTimeout(() => { void syncPreferred() }, d)
    })
    console.info(
      `[subtitle] 外挂字幕已装载:${subs.length} 条,可选 ${idOf.size} 条,映射 ${JSON.stringify(Array.from(idOf.entries()))},当前选中 ${player.getSelectedSubtitleStreamId?.() ?? -1}`,
    )
  }, [applyFallbackSubTrack])

  // ---------- 创建官方 AVPlayer(一次) ----------
  useEffect(() => {
    if (!surfaceRef.current || playerRef.current) return
    const wasmBaseUrl = new URL('wasm', WASM_BASE).href
    console.info('[player] init AVPlayer env:', {
      crossOriginIsolated: globalThis.crossOriginIsolated === true,
      wasmBaseUrl,
      useMSE: CAN_STREAM_RENDER ? false : useMseRef.current,
      streamRender: CAN_STREAM_RENDER,
    })
    // 无 WebGL 兜底:container 传 MediaStream,libmedia 走 MediaStreamTrackGenerator +
    // WritableStreamRender 输出 VideoFrame,再用 <video srcObject> 显示(不依赖 WebGL / MSE)
    let container: HTMLDivElement | InstanceType<typeof globalThis.MediaStream> = surfaceRef.current
    if (CAN_STREAM_RENDER) {
      const stream = new globalThis.MediaStream()
      mediaStreamRef.current = stream
      const v = document.createElement('video')
      v.autoplay = true
      v.playsInline = true
      v.muted = false
      v.className = 'ui-stream-video'
      v.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;z-index:1'
      surfaceRef.current.appendChild(v)
      streamVideoRef.current = v
      let attachTimer: number | null = null
      const stopAttachWatch = () => {
        if (attachTimer !== null) {
          window.clearInterval(attachTimer)
          attachTimer = null
        }
        stream.removeEventListener('addtrack', attachStream)
        streamAttachCleanupRef.current = null
      }
      const attachStream = () => {
        if (v.srcObject) {
          stopAttachWatch()
          return
        }
        // 必须等 MediaStream 真正有轨道后再挂到 srcObject:
        // 空 MediaStream 会让 Chromium/Edge 标签页的加载转圈一直不停
        if (stream.getVideoTracks().length === 0) return
        v.srcObject = stream
        stopAttachWatch()
        const p = v.play()
        if (p) {
          p.catch(() => {
            // 自动播放策略拦截带声音播放时,降级静音先出画面,等用户手势再取消静音
            v.muted = true
            void v.play().catch(() => {})
          })
        }
      }
      stream.addEventListener('addtrack', attachStream)
      // Chromium 里 MediaStream 的 addtrack 事件在跨线程/Generator 场景下不一定触发,补一个轻量轮询兜底
      attachTimer = window.setInterval(attachStream, 100)
      streamAttachCleanupRef.current = stopAttachWatch
      attachStream()
      container = stream
    }
    const player = new AVPlayer({
      container: container as never,
      // 指向自托管 public/wasm(格式 `<base>/decode/aac.wasm`),不传时 libmedia 默认去 jsdelivr CDN 拉
      wasmBaseUrl,
      findBestStream: ((
        streams: Array<{ id?: number; index?: number; disposition?: number; attachedPic?: number }>,
        mediaType: number,
      ) => {
        console.info('[lite] findBestStream mediaType =', mediaType, 'streams =', streams.length)
        const proxies = (playerRef.current?.getStreams?.() ?? []) as unknown as Array<{
          id: number
          index?: number
          metadata?: Record<string, unknown>
          codecparProxy?: {
            codecType?: unknown
            codecId?: unknown
            channels?: unknown
            chLayout?: { order: unknown; nbChannels: number; u: { mask: bigint } }
          }
        }>
        const proxyOf = (id?: number) => proxies.find((x) => x.id === id)
        const cpOf = (id?: number) => proxyOf(id)?.codecparProxy
        const libAudioMeta = (id?: number) => {
          const proxy = proxyOf(id)
          const cp = proxy?.codecparProxy
          const meta = proxy?.metadata ?? {}
          return {
            channels: Number(cp?.chLayout?.nbChannels ?? cp?.channels ?? 0) || 0,
            language: String(meta.language ?? meta.LANGUAGE ?? ''),
            title: String(meta.title ?? meta.TITLE ?? ''),
          }
        }
        const pool = streams.filter((s) => {
          // MP4 的封面图(MJPEG attached picture)也是 video 流:必须排除,
          // 否则会被选成主视频去加载 mjpeg 解码器(还会导致无此 wasm 时整条链路失败)。
          if (Number(s.attachedPic ?? 0) !== 0 || (Number(s.disposition ?? 0) & 1024) !== 0) return false
          const cp = cpOf(s.id)
          return cp ? Number(cp.codecType) === mediaType : false
        })
        if (mediaType === 1) {
          const selected = selectedAudioRef.current
          // 严格零转码:没有本地可解码音轨/用户选择无声播放时不选任何音频流;绝不回落到 pool[0]
          if (audioSilentRef.current || !selected || selected.index === undefined) {
            console.info('[lite] findBestStream audio: silent/no-local-audio mode, return none')
            return undefined
          }
          const hintCh = Number(selected.channels ?? 0)
          for (const s of pool) {
            const cp = cpOf(s.id) as
              | { chLayout?: { order: unknown; nbChannels: number; u: { mask: bigint } } }
              | undefined
            const layout = cp?.chLayout
            if (!layout) continue
            const nb = Number(layout.nbChannels ?? 0)
            console.info('[lite] audio#', s.index, 'order', Number(layout.order), 'ch', nb, 'mask', String(layout.u?.mask ?? 0n))
            if (nb > 0 && Number(layout.order) === 0) {
              ;(layout as { order: unknown }).order = 1
              ;(layout.u as { mask: bigint }).mask = CHANNEL_DEFAULT_MASK[nb] ?? 0x3Fn
            } else if (nb <= 0 && hintCh > 0) {
              ;(layout as { nbChannels: unknown }).nbChannels = hintCh
              ;(layout as { order: unknown }).order = 1
              ;(layout.u as { mask: bigint }).mask = CHANNEL_DEFAULT_MASK[hintCh] ?? 0x3Fn
            }
          }
          const selectedCodecId = AUDIO_CODEC_ID[normalizeCodecName(selected.codec)]
          const hinted = pool.find((s) => s.index === selected.index)
          if (hinted) {
            const hintedCodecId = Number(cpOf(hinted.id)?.codecId)
            if (selectedCodecId === undefined || hintedCodecId === selectedCodecId) {
              return hinted
            }
            console.warn('[lite] audio index matched stream but codecId mismatch, trying metadata fallback', {
              selectedIndex: selected.index, selectedCodec: selected.codec, selectedCodecId, hintedCodecId,
            })
          }
          // Emby MediaStream.Index 与 libmedia stream.index 不一致时的兜底:
          // 仅在 codecId 相同且声道/语言/标题元数据全部不冲突、且候选唯一时才选用;
          // 多条同编码音轨无法区分时拒绝自动选择,避免选错音轨。
          if (selectedCodecId !== undefined) {
            const candidates = pool.filter((s) => Number(cpOf(s.id)?.codecId) === selectedCodecId)
            const matched = candidates.filter((s) => libAudioStreamMatchesDescriptor(selected, libAudioMeta(s.id)))
            if (matched.length === 1) {
              console.warn('[lite] selected audio matched by codec+metadata fallback', {
                selectedIndex: selected.index, selectedCodec: selected.codec, matchedIndex: matched[0].index,
              })
              return matched[0]
            }
            if (matched.length > 1) {
              console.warn('[lite] ambiguous audio stream mapping, refusing auto selection', {
                selectedIndex: selected.index,
                selectedCodec: selected.codec,
                candidates: matched.map((s) => ({ index: s.index, ...libAudioMeta(s.id) })),
              })
              return undefined
            }
          }
          console.warn('[lite] selected audio stream could not be mapped uniquely; refusing fallback', {
            selectedIndex: selected.index, selectedCodec: selected.codec,
            pool: pool.map((s) => ({ index: s.index, codecId: cpOf(s.id)?.codecId, ...libAudioMeta(s.id) })),
          })
          return undefined
        }
        if (mediaType === 3) {
          // 字幕:只从当前内核真正支持的编码里选默认轨，避免把不支持的位图字幕
          // (PGS/DVDSUB 等)选成初始字幕导致 subtitleRender 无法建立、后续切轨全部失败。
          const pl = playerRef.current as unknown as SubtitlePlayerLike | null
          const supported = pool.filter((s) => {
            const cp = cpOf(s.id) as { codecId?: unknown } | undefined
            return isSubtitleCodecSupportedByKernel(pl, cp?.codecId)
          })
          console.info('[lite] findBestStream subtitle:', {
            pool: pool.map((s) => ({ index: s.index, codecId: cpOf(s.id)?.codecId })),
            supported: supported.map((s) => s.index),
          })
          if (supported.length === 0) return undefined
          return supported.find((s) => (Number(s.disposition ?? 0) & 1) !== 0) ?? supported[0]
        }
        return pool[0]
      }) as never,
      enableWorker: globalThis.crossOriginIsolated === true,
      enableWebGPU: false,
      enableHardware: true,
      enableWebCodecs: true,
      // 20 秒预读:主线程已有 MemoryCacheIOLoader 分块缓存(桌面 192MB / 移动 96MB),
      // 缩小 libmedia 内部 demux 队列可显著降低 Worker WASM 堆占用,同时不损失快退命中率。
      preLoadTime: 20,
      audioWorkletBufferLength: coarsePointerRef.current ? 40 : 10,
      checkUseMSE: () => (CAN_STREAM_RENDER ? false : useMseRef.current),
    } as never)
    playerRef.current = player
    ;(window as unknown as Record<string, unknown>).__litePlayer = player
    ;(window as unknown as Record<string, unknown>).__AVP = AVPlayer
  }, [])

  // ---------- 用户手势恢复音频上下文 ----------
  const recoverAudioCtx = useCallback(() => {
    try {
      const AP = AVPlayer as unknown as { isAudioContextSuspended?: () => boolean; startAudioContext?: () => Promise<void> }
      const p = playerRef.current as unknown as { resume?: () => Promise<void> } | null
      const kick = async () => {
        if (AP.isAudioContextSuspended?.()) await AP.startAudioContext?.()
        await p?.resume?.()
        await playerRef.current?.play().catch(() => {})
      }
      void kick()
    } catch { /* ignore */ }
  }, [])

  // MediaStream 兜底模式:首帧前 <video> 先静音自动播放,任意用户手势后取消静音恢复声音
  useEffect(() => {
    if (!CAN_STREAM_RENDER) return
    const unlock = () => {
      const v = streamVideoRef.current
      if (!v) return
      if (v.muted) v.muted = false
      if (v.paused) void v.play().catch(() => {})
    }
    document.addEventListener('pointerdown', unlock, { passive: true })
    document.addEventListener('keydown', unlock)
    document.addEventListener('touchstart', unlock, { passive: true })
    return () => {
      document.removeEventListener('pointerdown', unlock)
      document.removeEventListener('keydown', unlock)
      document.removeEventListener('touchstart', unlock)
    }
  }, [])

  useEffect(() => {
    if (status !== 'ready') return
    const onGesture = () => {
      if (audioSilentRef.current) return
      if (!audioAliveRef.current) {
        audioRecoveringRef.current = true
        window.setTimeout(() => { audioRecoveringRef.current = false }, 900)
        recoverAudioCtx()
        window.setTimeout(() => {
          smartPlay()
          const pos = suspendPosRef.current
          const p = playerRef.current
          if (pos > 1 && p) {
            const nowSec = Number(p.currentTime ?? 0) / 1000
            if (Math.abs(nowSec - pos) > 2) {
              seekCtl.markSeekDone()
              void p.seek(BigInt(Math.round(pos * 1000))).catch(() => {})
            }
          }
        }, 250)
      }
    }
    document.addEventListener('pointerdown', onGesture)
    document.addEventListener('keydown', onGesture)
    document.addEventListener('touchstart', onGesture, { passive: true })
    return () => {
      document.removeEventListener('pointerdown', onGesture)
      document.removeEventListener('keydown', onGesture)
      document.removeEventListener('touchstart', onGesture)
    }
  }, [status, recoverAudioCtx, smartPlay])

  // ---------- 全局崩溃捕获 ----------
  useEffect(() => {
    const show = (msg: string) => reportFatal(msg)
    const BENIGN = [
      'player status is not loaded',
      'The play() request was interrupted',
      'interacted with the',
      'AbortError',
      'exitFullscreen',
      ' lock',
      // 移动端切全屏/旋转尺寸瞬间，libmedia 的 2D Canvas 渲染线程可能偶发绘制到刚被回收的 VideoFrame；
      // 下一帧会自动恢复，不应弹红色崩溃浮层挡住画面。
      'The VideoFrame has been closed',
    ]
    const benign = (m: string) => BENIGN.some((p) => m.includes(p))
    // MSE(原生 <video>)通道无法解码当前视频时(无 WebGL 降级后常见于 HEVC/不支持的封装):
    // 不再叠加内核 JS 错误浮层,统一显示中性失败页;不裸匹配 NotSupportedError 以免误伤全屏/WakeLock 等异常
    const isMseFatal = (m: string) =>
      m.includes('appendBuffer') ||
      m.includes('HTMLMediaElement.error') ||
      m.includes('SourceBuffer') ||
      (m.includes('MediaSource') && m.includes('NotSupportedError'))
    const mseFatalHint = () => {
      setStatus('error')
      setErrText('播放失败:当前视频无法在浏览器中解码或容器无法解析,请点击重试或返回。')
    }
    const onErr = (e: ErrorEvent) => {
      if (!e.message) return
      if (benign(e.message)) {
        if (e.cancelable) e.preventDefault()
        return
      }
      if (isMseFatal(e.message)) {
        if (e.cancelable) e.preventDefault()
        mseFatalHint()
        return
      }
      show('JS错误: ' + e.message)
    }
    const onRej = (e: PromiseRejectionEvent) => {
      const m = String(e.reason?.message ?? e.reason)
      if (benign(m)) {
        if (e.cancelable) e.preventDefault()
        return
      }
      if (isMseFatal(m)) {
        if (e.cancelable) e.preventDefault()
        mseFatalHint()
        return
      }
      show('Promise拒绝: ' + m)
    }
    window.addEventListener('error', onErr)
    window.addEventListener('unhandledrejection', onRej)
    return () => {
      window.removeEventListener('error', onErr)
      window.removeEventListener('unhandledrejection', onRej)
      document.getElementById('ewp-fatal')?.remove()
    }
  }, [])

  // ---------- 生命周期事件绑定(只绑定一次，避免重复注册监听器) ----------
  useEffect(() => {
    const player = playerRef.current
    if (!player) return
    const onError = (...args: unknown[]) => {
      const e = args[1] ?? args[0]
      const msg = String((e as { message?: string })?.message ?? e).slice(0, 300)
      console.error('[player] libmedia ERROR', args)
      if (msg.includes('demux error')) {
        demuxErrCountRef.current += 1
        if (demuxErrCountRef.current >= 3) escalateRef.current('WASM 解封装连续失败')
      }
      if (CAN_STREAM_RENDER) {
        setStatus('error')
        setErrText('播放失败:当前视频无法在浏览器中解码或容器无法解析,请点击重试或返回。')
        return
      }
      reportFatal('内核: ' + msg)
    }
    const onFirstAudio = () => { audioAliveRef.current = true; setAudioDead(false) }
    const onAudioRunning = () => { audioAliveRef.current = true; setAudioDead(false) }
    const onFirstVideo = () => {
      setGotFirstFrame(true)
      // 首帧出来后再恢复真实音量，避免加载时声音比画面先出现
      try {
        player.setVolume(mutedRef.current ? 0 : volumeRef.current)
      } catch { /* ignore */ }
    }
    const onLoaded = async () => {
      startedRef.current = true
      readyAtRef.current = Date.now()
      setStatus('ready')
      setStage('')
      // 立即同步总时长，避免刚起播时 dur 状态还是 0 导致首次 seek 被丢弃
      try {
        const d = player.getDuration()
        if (d > 0n) setDur(Number(d) / 1000)
      } catch { /* ignore */ }
      // 首帧渲染前先临时静音，避免音频抢跑
      try { player.setVolume(0) } catch { /* ignore */ }
      // 兜底：若部分设备未触发 FIRST_VIDEO_RENDERED，3 秒后恢复音量
      window.setTimeout(() => {
        try {
          player.setVolume(mutedRef.current ? 0 : volumeRef.current)
        } catch { /* ignore */ }
      }, 3000)

      const target = resumeSecRef.current
      resumeSecRef.current = 0
      if (target > 0) {
        const verify = () => {
          if (resumeVerifyTimerRef.current) window.clearTimeout(resumeVerifyTimerRef.current)
          resumeVerifyTimerRef.current = window.setTimeout(() => {
            resumeVerifyTimerRef.current = null
            const p = playerRef.current
            if (!p || reloadingRef.current) return
            if (seekCtl.hasLock() || seekCtl.sinceLastSeekDone() < 2500) return
            // 首帧尚未出来时仍在 WASM 软解关键帧，避免重复 seek 触发昂贵的解码器 reset
            if (!gotFirstFrameRef.current) {
              console.info(`[resume] 首帧未出，跳过重复续播校验 seek (target=${target.toFixed(1)}s)`)
              return
            }
            const nowSec = Number(p.currentTime ?? 0) / 1000
            // 仅在真正回落到开头(seek 未生效)或严重偏离目标(>15s)时重试，避免 HEVC 大 GOP 关键帧偏移误触发 reset
            const jumpedBackToStart = target > 15 && nowSec < 2
            const severelyOff = Math.abs(nowSec - target) > 15
            if (jumpedBackToStart || severelyOff) {
              console.warn(`[resume] 续播未生效(${nowSec.toFixed(1)}s ≠ ${target.toFixed(1)}s),重新 seek`)
              seekCtl.markSeekDone()
              void p.seek(BigInt(Math.round(target * 1000))).catch(() => {})
            } else if (Math.abs(nowSec - target) > 3) {
              console.info(`[resume] 续播已落到附近关键帧(${nowSec.toFixed(1)}s, 目标 ${target.toFixed(1)}s),跳过重复 seek`)
            }
          }, 2500)
        }
        try {
          await player.seek(BigInt(Math.round(target * 1000)))
          seekCtl.markSeekDone()
          // 续播 seek 后重置缓存进度基线到目标位置
          try {
            const st = playerRef.current?.getStats?.()
            bufBaseBytesRef.current = Number(st?.bufferReceiveBytes ?? 0)
            bufBaseSecRef.current = target
          } catch { /* ignore */ }
          setCur(target)
          verify()
        } catch {
          let applied = false
          const applySeek = () => {
            if (applied || reloadingRef.current) return
            applied = true
            seekCtl.markSeekDone()
            seekCtl.setExternalLock(target, 6000)
            setCur(target)
            void player.seek(BigInt(Math.round(target * 1000))).catch(() => {})
            verify()
          }
          player.one(Events.FIRST_VIDEO_RENDERED, () => applySeek())
          window.setTimeout(applySeek, 4000)
        }
      }
      smartPlay()
    }
    const onPaused = () => { pausedRef.current = true; setPaused(true) }
    const onPlayed = () => { pausedRef.current = false; setPaused(false) }
    const onTime = () => {
      if (pausedRef.current) pausedRef.current = false
      try {
        const nowMs = Date.now()
        const nowSec = Number(player.currentTime ?? 0) / 1000
        // 只在 libmedia 真正处于 SEEKING/本次 seek 尚未结束时保持 UI 目标时间;
        // seek 完成后立刻回到实际 currentTime(避免 keyframe 偏移导致 UI 卡在旧目标 6 秒)
        const lock = seekCtl.resolveUiLock(nowMs, Number(player.getStatus?.() ?? 0))
        if (lock) {
          setCur(lock.target)
          return
        }
        let st: { videoRenderFramerate?: unknown } | undefined
        try { st = player.getStats?.() } catch { /* ignore */ }
        if (!gotFirstFrameRef.current) {
          try {
            const isMSE = !!surfaceRef.current?.querySelector('video')
            if (isMSE || Number(st?.videoRenderFramerate ?? 0) > 0) {
              setGotFirstFrame(true)
              player.setVolume(mutedRef.current ? 0 : volumeRef.current)
            }
          } catch { /* ignore */ }
        }
        if (!useMseRef.current && gotFirstFrameRef.current && !pausedRef.current && durRef.current > 0) {
          const fps = Number(st?.videoRenderFramerate ?? 0)
          lowFpsTicksRef.current = fps > 0 && fps < 12 ? lowFpsTicksRef.current + 1 : 0
          if (lowFpsTicksRef.current >= 12) {
            lowFpsTicksRef.current = 0
            escalateRef.current('软解帧率过低(' + fps.toFixed(1) + 'fps)')
          }
        }
        // 仅在已经出过首帧、且非暂停、且本次 seek 后持续长时间无解码/无渲染进展时才触发软重载。
        // 之前在首帧尚未解出或 WASM HEVC 正在解关键帧时也会在 4 个 tick 内误触发 hardReload，
        // 导致拉进度/起播时反复 CONTEXT_LOST_WEBGL、重载翻倍、PGS 字幕被清空。
        if (gotFirstFrameRef.current && !pausedRef.current && seekCtl.sinceLastSeekDone() < 12000) {
          let vDead = false
          try {
            const st2 = player.getStats?.() as { videoRenderFramerate?: unknown; videoFrameDecodeCount?: unknown } | undefined
            const fps = Number(st2?.videoRenderFramerate ?? 0)
            const dec = Number(st2?.videoFrameDecodeCount ?? 0)
            const advancing = dec !== firstFrameRecoveryRef.current.lastDec && dec > 0
            if (advancing) firstFrameRecoveryRef.current.lastDec = dec
            vDead = fps === 0 && !advancing
          } catch { /* ignore */ }
          vDeadCountRef.current = vDead ? vDeadCountRef.current + 1 : 0
          if (vDeadCountRef.current >= 12) {
            vDeadCountRef.current = 0
            console.warn('[player] seek 后视频持续无解码无渲染,软重载恢复')
            vDeadReloadCountRef.current += 1
            if (vDeadReloadCountRef.current >= 2) escalateRef.current('WASM 视频反复无渲染')
            void hardReloadRef.current(Number(player.currentTime ?? 0) / 1000)
            return
          }
        } else {
          vDeadCountRef.current = 0
        }
        if (nowMs - lastUiTickRef.current < 400) return
        lastUiTickRef.current = nowMs
        setCur(nowSec)
        const d = player.getDuration()
        setDur(d > 0n ? Number(d) / 1000 : 0)
      } catch { /* ignore */ }
    }
    const onEnded = () => {
      void api.reportStopped({
        ItemId: itemId,
        MediaSourceId: msRef.current?.Id,
        PlaySessionId: playSessionRef.current,
        PositionTicks: 0,
      }).catch(() => {})
      void api.markPlayed(itemId).catch(() => {})
      void (async () => {
        const curItem = itemRef.current
        if (!curItem || curItem.Type !== 'Episode' || !curItem.SeriesId || !curItem.SeasonId) return
        try {
          const eps = await api.episodes(curItem.SeriesId, curItem.SeasonId)
          const idx = eps.findIndex((x) => x.Id === curItem.Id)
          const next = eps.slice(idx + 1).find((x) => !x.UserData?.Played)
          if (next) navigateToEpisode(next.Id)
          else goToDetail()
        } catch { goToDetail() }
      })()
    }

    player.on(Events.ERROR, onError)
    player.on(Events.FIRST_AUDIO_RENDERED, onFirstAudio)
    player.on(Events.AUDIO_CONTEXT_RUNNING, onAudioRunning)
    player.on(Events.FIRST_VIDEO_RENDERED, onFirstVideo)
    player.on(Events.LOADED, onLoaded)
    player.on(Events.PAUSED, onPaused)
    player.on(Events.PLAYED, onPlayed)
    player.on(Events.TIME, onTime)
    player.on(Events.ENDED, onEnded)

    return () => {
      player.off?.(Events.ERROR, onError)
      player.off?.(Events.FIRST_AUDIO_RENDERED, onFirstAudio)
      player.off?.(Events.AUDIO_CONTEXT_RUNNING, onAudioRunning)
      player.off?.(Events.FIRST_VIDEO_RENDERED, onFirstVideo)
      player.off?.(Events.LOADED, onLoaded)
      player.off?.(Events.PAUSED, onPaused)
      player.off?.(Events.PLAYED, onPlayed)
      player.off?.(Events.TIME, onTime)
      player.off?.(Events.ENDED, onEnded)
    }
  }, [api, itemId, navigate, navigateToEpisode, goToDetail, smartPlay, seekCtl])

  // ---------- 初始化:媒体信息 + 严格零转码播放决策 ----------
  useEffect(() => {
    let cancelled = false
    silentStarterRef.current = null
    ;(async () => {
      try {
        const it = await api.item(itemId)
        if (cancelled) return
        setItem(it)
        const playable = ['Movie', 'Episode', 'Video', 'MusicVideo']
        if (!playable.includes(it.Type)) {
          navigate(`/item/${it.Id}`, { replace: true })
          return
        }
        const info = await api.playbackInfo(itemId, profile, 0, sessionMsId || undefined)
        if (cancelled) return
        setSilentOffer(false)

        const applyResolved = (res: ResolvedDirectPlay) => {
          if (cancelled) return
          playSessionRef.current = info.PlaySessionId
          msRef.current = res.mediaSource
          selectedAudioRef.current = res.selectedAudio
            ? {
                index: res.selectedAudioIndex ?? res.selectedAudio.Index,
                codec: res.selectedAudio.Codec,
                channels: res.selectedAudio.Channels,
                language: res.selectedAudio.Language,
                title: res.selectedAudio.DisplayTitle ?? res.selectedAudio.Title,
              }
            : null
          audioSilentRef.current = res.audioMode === 'silent'
          extSubsPRef.current = prepareExternalSubs().catch(() => [])
          const pos = (it.UserData?.PlaybackPositionTicks ?? 0) / 10_000_000
          resumeSecRef.current = pos > 10 ? pos - 0.75 : 0
          setBadge(sessionRouteName || '直连')
          setPlaybackNotice(res.notice ?? '')
          setSilentOffer(false)
          setSrc({ url: res.url, kind: 'direct', ext: res.ext })
          console.info('[playback] resolved DirectPlay', {
            itemId,
            container: res.container,
            audioMode: res.audioMode,
            selectedAudioIndex: res.selectedAudioIndex,
            notice: res.notice,
            diagnostics: res.diagnostics,
          })
        }

        const baseParams = {
          itemId,
          item: it,
          info,
          requestedMediaSourceId: sessionMsId || undefined,
          api,
        }
        const res = resolvePlayback({ ...baseParams, allowSilentAudio: false })
        if (!res.ok) {
          if (res.canSilentPlay) {
            silentStarterRef.current = () => {
              if (cancelled) return
              const silentRes = resolvePlayback({ ...baseParams, allowSilentAudio: true })
              if (silentRes.ok) {
                applyResolved(silentRes)
              } else {
                setSilentOffer(false)
                setStatus('error')
                setErrText(silentRes.message)
              }
            }
            setSilentOffer(true)
          }
          setStatus('error')
          setErrText(res.detail ? `${res.message}（${res.detail}）` : res.message)
          console.warn('[playback] rejected by strict policy', res.code, res.message, res.detail, res.diagnostics)
          return
        }
        applyResolved(res)
      } catch (e) {
        if (!cancelled) {
          setSilentOffer(false)
          setStatus('error')
          setErrText(e instanceof Error ? e.message : String(e))
        }
      }
    })()
    return () => {
      cancelled = true
      silentStarterRef.current = null
    }
  }, [api, itemId, navigate, profile, resolveNonce, sessionMsId, sessionRouteName, prepareExternalSubs])

  // ---------- MSE 兼容通道启动看门狗:无 WebGL 降级 MSE 后若一直无首帧,给出中性失败提示 ----------
  useEffect(() => {
    if (status !== 'ready' || gotFirstFrame || paused) return
    if (!(useMseRef.current || !HAS_REAL_WEBGL)) return
    const t = window.setTimeout(() => {
      if (gotFirstFrameRef.current) return
      const v = surfaceRef.current?.querySelector('video') as HTMLVideoElement | null
      if (v && v.readyState >= 2 && v.videoWidth > 0) return
      setStatus('error')
      setErrText('播放失败:当前视频解码初始化超时,请点击重试或返回。')
    }, 10000)
    return () => window.clearTimeout(t)
  }, [status, gotFirstFrame, paused])

  // ---------- 换源加载(官方 LoadOptions) ----------
  useEffect(() => {
    const player = playerRef.current
    if (!src || !player) return
    let cancelled = false
    srcRef.current = src
    ;(async () => {
      try {
        setStage('正在建立播放链路…')
        seekCtl.resetForLoad()
        firstFrameRecoveryRef.current = { tried: false, lastDec: -1, lastChangeAt: 0 }
        // 兼容回退/换源时旧实例可能仍处于 PLAYING/LOADING 等状态,libmedia 要求先 stop 再 load
        try {
          if (Number(player.getStatus?.() ?? 0) !== 0) await player.stop(true)
        } catch { /* ignore */ }
        const v0 = (msRef.current?.MediaStreams ?? []).find((x) => x.Type === 'Video')
        // WebCodecs 预检:Edge 无系统 HEVC 10bit 扩展时直接关闭本次会话的 WebCodecs/硬解尝试,
        // 一步到位启动多线程 WASM 软解,彻底避免硬解报错回退丢首帧与二次 seek。
        if (v0) {
          const wc = await probeWebCodecsVideoSupport({
            codec: v0.Codec,
            profile: v0.Profile,
            level: (v0 as { Level?: number }).Level,
            bitDepth: v0.BitDepth,
            width: v0.Width,
            height: v0.Height,
          })
          if (cancelled) return
          const opts = (player as unknown as { options?: { enableWebCodecs?: boolean; enableHardware?: boolean } }).options
          if (opts) {
            opts.enableWebCodecs = wc.supported
            opts.enableHardware = wc.supported
          }
          console.info('[player] WebCodecs preflight:', wc)
          if (!wc.supported) {
            const cid = VIDEO_CODEC_ID[(v0.Codec ?? '').toLowerCase()]
            if (cid !== undefined) WASM_VDEC_USED.add(cid)
          }
        }
        const br = v0?.BitRate ?? 0
        const preload = Math.min(64 * 1024 * 1024, Math.max(8 * 1024 * 1024, Math.round((br / 8) * 20)))
        const headers = api.streamHeaders()
        // 直连静态文件走主线程内存缓存 Loader:seek 后已下载区间可复用,不再整段重下;
        // 严格零转码模式 loadSource 只可能是原始文件 URL 或封装原始文件 Range 的缓存 Loader。
        const prevLoader = cacheLoaderRef.current
        if (prevLoader) {
          cacheLoaderRef.current = null
          void prevLoader.stop().catch(() => {})
        }
        let loadSource: string | MemoryCacheIOLoader = src.url
        if (src.kind === 'direct') {
          const forceBuiltin = rangeFallbackUrl === src.url
          if (forceBuiltin) {
            setLoaderNotice('服务器 Range 响应不规范，已切换为内置顺序加载器（不使用分块缓存）。')
          } else {
            setLoaderNotice('')
            const probe = await probeRangeSupport(src.url, headers)
            if (cancelled) return
            if (probe.mode === 'cache') {
              try {
                const loader = new MemoryCacheIOLoader({
                  url: src.url,
                  headers,
                  ext: src.ext || (msRef.current?.Container ?? 'mp4').split(',')[0] || 'mp4',
                  prefetchBytes: Math.min(32 * 1024 * 1024, preload),
                  historyBytes: Math.min(32 * 1024 * 1024, Math.max(16 * 1024 * 1024, Math.round(preload * 1.5))),
                  maxCacheBytes: pickMemoryCacheBudget(),
                  retryCount: 10,
                  retryInterval: 500,
                  preflight: probe,
                  onNotice: (msg) => {
                    if (!cancelled) setLoaderNotice(msg)
                  },
                  onRangeError: (msg) => {
                    if (cancelled) return
                    console.warn('[cache-io] 运行时 Range 校验失败,回退内置加载器:', msg)
                    setStatus('loading')
                    setStage('Range 校验失败，正在切换内置加载器…')
                    setRangeFallbackUrl(src.url)
                  },
                })
                cacheLoaderRef.current = loader
                loadSource = loader
                liveRxRef.current = null
                cacheAnchorRef.current = null
                setCacheSegs([])
              } catch (e) {
                console.warn('[cache-io] 初始化失败,回退内置拉流', e)
                setLoaderNotice('内存缓存加载器初始化失败，已回退内置加载器（不使用分块缓存）。')
              }
            } else if (probe.mode === 'builtin') {
              console.warn('[cache-io] 服务器 Range 不标准,回退内置加载器:', probe.reason)
              setLoaderNotice(`Range 直连缓存不可用（${probe.reason}），已回退原始文件内置加载器。`)
            } else {
              throw new Error(`无法读取媒体流：${probe.reason}`)
            }
          }
        }
        await player.load(loadSource as never, {
          ...(src.ext ? { ext: src.ext } : {}),
          ...(src.kind === 'direct' ? { maxProbeDuration: 15 } : {}),
          http: { headers },
          ioLoaderOptions: {
            preload,
            retryCount: 30,
            retryInterval: 2,
            readTimeout: 20,
          },
        } as never)
        if (cancelled) return
        try {
          const streams = (playerRef.current?.getStreams?.() ?? []) as unknown as Array<{
            id: number
            index?: number
            mediaType: string
            codecparProxy?: { channels?: unknown }
          }>
          const embyAudio = (msRef.current?.MediaStreams ?? []).filter((x) => x.Type === 'Audio')
          const auds = streams.filter((x) => String(x.mediaType ?? '').toLowerCase() === 'audio')
          const localAuds = audioSilentRef.current
            ? []
            : auds.filter((a) => {
                if (a.index === selectedAudioRef.current?.index) return true
                const em = embyAudio.find((x) => x.Index === a.index)
                return em ? isAudioCodecLocallyDecodable(em.Codec, em.Profile) : false
              })
          setAudioTracks(localAuds.map((a, i) => {
            const em = embyAudio.find((x) => x.Index === a.index)
            const ch = a.codecparProxy?.channels
            return {
              id: a.id,
              label: `音轨 ${i + 1}${em?.Codec ? ` · ${em.Codec.toUpperCase()}` : ''}${ch ? ` ${String(ch)}ch` : ''}`,
            }
          }))
          setSelectedAudioId(Number(playerRef.current?.getSelectedAudioStreamId?.() ?? -1))
        } catch { /* ignore */ }
        WASM_VDEC_USED.clear()
        const subs = await (extSubsPRef.current ?? Promise.resolve([]))
        if (cancelled) return
        extSubsLoadedRef.current = subs
        await attachSubtitles()
        if (cancelled) return
      } catch (e) {
        if (cancelled) return
        setStatus('error')
        setErrText(e instanceof Error ? e.message : String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [src, attachSubtitles, api, rangeFallbackUrl])

  // 卸载:停止上报 + 销毁
  useEffect(() => {
    return () => {
      const player = playerRef.current
      const posMs = Number(player?.currentTime ?? 0)
      try {
        void api
          .reportStopped({
            ItemId: itemId,
            MediaSourceId: msRef.current?.Id,
            PlaySessionId: playSessionRef.current,
            PositionTicks: Math.round((posMs / 1000) * 10_000_000),
          })
          .catch(() => {})
      } catch { /* ignore */ }
      // 主动释放播放器 canvas 的 WebGL 上下文:libmedia 自身不释放,反复进出播放页会耗尽
      // 浏览器 WebGL 上下文配额(Edge 上表现为后续播放引擎初始化失败/误判不支持 WebGL)
      try {
        const canvases = Array.from(surfaceRef.current?.querySelectorAll('canvas') ?? [])
        for (const cv of canvases) {
          try {
            const gl = (cv.getContext('webgl2') || cv.getContext('webgl')) as
              | (WebGLRenderingContext & { getExtension?: (name: string) => { loseContext?: () => void } | null })
              | null
            gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.()
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
      try {
        void cacheLoaderRef.current?.stop().catch(() => {})
      } catch { /* ignore */ }
      cacheLoaderRef.current = null
      void destroyPlayerAndRelease(player).catch(() => {})
      try {
        streamAttachCleanupRef.current?.()
        mediaStreamRef.current?.getTracks().forEach((t) => t.stop())
      } catch { /* ignore */ }
      streamAttachCleanupRef.current = null
      mediaStreamRef.current = null
      streamVideoRef.current?.remove()
      streamVideoRef.current = null
      playerRef.current = null
      extSubsPRef.current = null
      seekCtl.cancel()
      if (resumeVerifyTimerRef.current) {
        window.clearTimeout(resumeVerifyTimerRef.current)
        resumeVerifyTimerRef.current = null
      }
      // 清掉调试用的全局引用,避免离开播放页后旧的 AVPlayer/WASM 对象被挂在 window 上无法释放
      try {
        const w = window as unknown as Record<string, unknown>
        if (w.__litePlayer === player) w.__litePlayer = null
      } catch { /* ignore */ }
    }
  }, [api, itemId, seekCtl])

  // DOM 字体注册:libmedia 字幕是 DOM 渲染,靠 CSS 字体匹配
  useEffect(() => {
    if (status !== 'ready') return
    void registerFontFaces()
  }, [status])

  // ---------- 字幕容器对齐实际视频画面矩形(解决非全屏上下黑边时字幕乱跳) ----------
  const syncOverlayRect = useCallback(() => {
    const surface = surfaceRef.current
    if (!surface) return
    // 使用布局尺寸(clientWidth/Height)而不是 getBoundingClientRect:
    // 强制横屏时父容器带 rotate(90deg),boundingRect 会交换宽高,导致字幕框/缩放错位。
    const bw = surface.clientWidth || surface.getBoundingClientRect().width
    const bh = surface.clientHeight || surface.getBoundingClientRect().height
    if (bw <= 0 || bh <= 0) return

    const v = msRef.current?.MediaStreams?.find((x) => x.Type === 'Video')
    let vw = v?.Width || 0
    let vh = v?.Height || 0
    if (!(vw > 0 && vh > 0)) {
      try {
        const st = playerRef.current?.getStats?.() as { width?: unknown; height?: unknown } | undefined
        vw = Number(st?.width ?? 0)
        vh = Number(st?.height ?? 0)
      } catch { /* ignore */ }
    }
    if (!(vw > 0 && vh > 0)) { vw = 16; vh = 9 }

    const containerRatio = bw / bh
    const videoRatio = vw / vh

    let w = bw
    let h = bh
    let left = 0
    let top = 0
    if (containerRatio > videoRatio) {
      w = bh * videoRatio
      left = (bw - w) / 2
    } else {
      h = bw / videoRatio
      top = (bh - h) / 2
    }

    const assBoxes = surface.querySelectorAll('.ASS-box')
    assBoxes.forEach((node) => {
      const assBox = node as HTMLElement
      assBox.style.position = 'absolute'
      assBox.style.left = `${left}px`
      assBox.style.top = `${top}px`
      assBox.style.width = `${w}px`
      assBox.style.height = `${h}px`
      assBox.style.right = 'auto'
      assBox.style.bottom = 'auto'
      assBox.style.pointerEvents = 'none'
    })
  }, [])

  useEffect(() => {
    if (status !== 'ready') return
    let raf = 0
    const applyViewportSize = () => {
      raf = 0
      const surface = surfaceRef.current
      if (!surface) return
      const w = Math.max(1, Math.round(surface.clientWidth || surface.getBoundingClientRect().width))
      const h = Math.max(1, Math.round(surface.clientHeight || surface.getBoundingClientRect().height))
      if (!CAN_STREAM_RENDER) {
        try {
          const p = playerRef.current
          if (p && typeof p.resize === 'function') p.resize(w, h)
        } catch { /* ignore */ }
      }
      syncOverlayRect()
    }
    const scheduleViewportSize = () => {
      if (raf) return
      raf = window.requestAnimationFrame(applyViewportSize)
    }
    syncOverlayRect()
    scheduleViewportSize()
    const mo = new MutationObserver(() => syncOverlayRect())
    const surface = surfaceRef.current
    if (surface) mo.observe(surface, { childList: true, subtree: true })
    const ro = typeof ResizeObserver !== 'undefined' && surface
      ? new ResizeObserver(() => scheduleViewportSize())
      : null
    if (ro && surface) ro.observe(surface)
    window.addEventListener('resize', scheduleViewportSize)
    window.addEventListener('orientationchange', scheduleViewportSize)
    document.addEventListener('fullscreenchange', scheduleViewportSize)
    window.visualViewport?.addEventListener('resize', scheduleViewportSize)
    return () => {
      if (raf) window.cancelAnimationFrame(raf)
      mo.disconnect()
      ro?.disconnect()
      window.removeEventListener('resize', scheduleViewportSize)
      window.removeEventListener('orientationchange', scheduleViewportSize)
      document.removeEventListener('fullscreenchange', scheduleViewportSize)
      window.visualViewport?.removeEventListener('resize', scheduleViewportSize)
    }
  }, [status, gotFirstFrame, forceLandscape, syncOverlayRect])

  // ---------- 位图字幕(PGS/DVDSUB 等)能力检查与按需选择 ----------
  useEffect(() => {
    if (status !== 'ready') return
    const player = playerRef.current
    const ms = msRef.current
    if (!player || !ms) return
    const all = (ms.MediaStreams ?? []).filter((x) => x.Type === 'Subtitle')
    const textSubs = all.filter((x) => !isBitmapSubtitleCodec(x.Codec))
    const picked = sessionSubIndex != null ? all.find((x) => x.Index === sessionSubIndex) : undefined
    let targetSub: MediaStream | undefined
    if (picked && isBitmapSubtitleCodec(picked.Codec)) {
      targetSub = picked
    } else if (!picked && textSubs.length === 0) {
      targetSub = all.find((x) => (x.Language ?? '').toLowerCase().startsWith('zh')) ?? all[0]
    }
    if (!targetSub) return

    interface LibStreamLike {
      id: number
      index?: number
      codecparProxy?: { codecId?: unknown }
    }
    const streams = (player.getStreams?.() ?? []) as unknown as LibStreamLike[]
    const target = streams.find((s) => Number(s.index) === targetSub!.Index)
    if (!target) {
      console.warn(`[subtitle] 位图字幕轨 ${targetSub.Index}(${targetSub.Codec ?? ''})在解封装流中未找到对应轨道，无法选择`)
      setSubtitleNotice(`位图字幕轨 ${targetSub.Index}（${targetSub.Codec ?? '图形字幕'}）未被当前解封装器识别，无法显示。`)
      return
    }
    const codecId = Number(target.codecparProxy?.codecId)
    const kernelSupported = isSubtitleCodecSupportedByKernel(player as unknown as SubtitlePlayerLike, codecId)
    console.info('[subtitle] 位图字幕能力检查:', {
      embyIndex: targetSub.Index,
      codec: targetSub.Codec,
      libStreamId: target.id,
      libCodecId: codecId,
      kernelSupported,
    })
    if (!kernelSupported) {
      const msg = `当前字幕轨 ${targetSub.Index}（${targetSub.Codec ?? '位图字幕'}）为位图字幕，本地播放内核不支持渲染，无法显示字幕；请选择文本字幕轨。`
      console.warn('[subtitle] 位图字幕不受当前内核支持，已跳过 selectSubtitle:', {
        embyIndex: targetSub.Index,
        codec: targetSub.Codec,
        libStreamId: target.id,
        libCodecId: codecId,
      })
      setSubtitleNotice(msg)
      setSubOn(false)
      return
    }

    // libmedia 的 subtitleRender 在 play() 时才创建；续播 seek 较长时可能晚于本 effect 的首次执行。
    // 这里轮询等待内核就绪，再做真实选择校验；避免初次误判失败后把 subOn 置为 false 导致 Canvas 被隐藏。
    let cancelled = false
    let timer: number | undefined
    let attempts = 0
    const maxAttempts = 100
    const nextDelay = () => (attempts <= 10 ? 100 : attempts <= 25 ? 300 : 500)
    const trySelect = async () => {
      if (cancelled || playerRef.current !== player) return
      attempts += 1
      const libPlayer = player as unknown as SubtitlePlayerLike
      const hasRenderer = Boolean(libPlayer.subtitleRender && libPlayer.selectedSubtitleStream)
      if (hasRenderer) {
        const res = await selectSubtitleChecked(player as unknown as SubtitlePlayerLike, target.id)
        if (cancelled || playerRef.current !== player) return
        if (res.ok) {
          player.setSubtitleEnable(true)
          setSelectedSubEmby(targetSub!.Index)
          setSubOn(true)
          setSubtitleNotice('')
          if (codecId === 94214 && !pgsActiveRef.current) {
            pgsDecoderRef.current?.reset()
            pgsActiveRef.current = true
            setPgsActive(true)
          }
          console.info(
            `[subtitle] 位图字幕轨已选:轨 ${targetSub!.Index} (streamId=${target.id}, codecId=${codecId}, attempts=${attempts})`,
          )
          return
        }
        if (attempts < maxAttempts) {
          timer = window.setTimeout(() => { void trySelect() }, nextDelay())
          return
        }
        console.warn('[subtitle] 位图字幕轨选择失败:', {
          embyIndex: targetSub!.Index,
          codec: targetSub!.Codec,
          libStreamId: target.id,
          currentId: res.selectedId,
          reason: res.reason,
        })
        setSubtitleNotice(`字幕轨 ${targetSub!.Index} 选择失败：${res.reason ?? '未知原因'}`)
        setSubOn(false)
        return
      }
      if (attempts < maxAttempts) {
        timer = window.setTimeout(() => { void trySelect() }, nextDelay())
        return
      }
      const lp = player as unknown as {
        subtitleRender?: unknown
        selectedSubtitleStream?: unknown
        isMediaStreamMode?: () => boolean
        getStatus?: () => number
      }
      console.warn('[subtitle] 位图字幕渲染器未就绪，无法选择:', {
        embyIndex: targetSub!.Index,
        streamId: target.id,
        libCodecId: codecId,
        hasSubtitleRender: Boolean(lp.subtitleRender),
        hasSelectedSubtitleStream: Boolean(lp.selectedSubtitleStream),
        isMediaStreamMode: (() => { try { return lp.isMediaStreamMode?.() } catch { return undefined } })(),
        playerStatus: (() => { try { return lp.getStatus?.() } catch { return undefined } })(),
        attempts,
      })
      setSubtitleNotice(`字幕轨 ${targetSub!.Index} 的字幕渲染器未就绪，无法显示字幕。`)
      setSubOn(false)
    }
    timer = window.setTimeout(() => { void trySelect() }, 300)
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [status, itemId, sessionSubIndex, reloadNonce])

  // ---------- 进度上报(开始 + 每 10 秒) ----------
  useEffect(() => {
    if (status !== 'ready') return
    void api
      .reportPlayingStart({
        ItemId: itemId,
        MediaSourceId: msRef.current?.Id,
        PlaySessionId: playSessionRef.current,
        CanSeek: true,
      })
      .catch(() => {})
    const heal = setTimeout(() => {
      const player = playerRef.current
      if (!player) return
      const sec = Number(player.currentTime ?? 0) / 1000
      void api
        .reportProgress({
          ItemId: itemId,
          MediaSourceId: msRef.current?.Id,
          PlaySessionId: playSessionRef.current,
          PositionTicks: Math.round(sec * 10_000_000),
          CanSeek: true,
          IsPaused: pausedRef.current,
        })
        .catch(() => {})
    }, 2500)
    const timer = setInterval(() => {
      const player = playerRef.current
      if (!player) return
      const sec = Number(player.currentTime ?? 0) / 1000
      void api
        .reportProgress({
          ItemId: itemId,
          MediaSourceId: msRef.current?.Id,
          PlaySessionId: playSessionRef.current,
          PositionTicks: Math.round(sec * 10_000_000),
          CanSeek: true,
          IsPaused: pausedRef.current,
        })
        .catch(() => {})
    }, 10_000)
    return () => {
      clearTimeout(heal)
      clearInterval(timer)
    }
  }, [status, api, itemId])

  // ---------- 看门狗:视频/音频停滞 ----------
  const hardReload = useCallback(async (atSec: number) => {
    const player = playerRef.current
    if (!player || !srcRef.current) return
    if (reloadingRef.current) return
    reloadingRef.current = true
    setGotFirstFrame(false)
    audioAliveRef.current = false
    firstFrameRecoveryRef.current = { tried: false, lastDec: -1, lastChangeAt: 0 }
    setStage('正在恢复播放…')
    try {
      WASM_VDEC_USED.clear()
      const src = srcRef.current
      const v0 = (msRef.current?.MediaStreams ?? []).find((x) => x.Type === 'Video')
      const br = v0?.BitRate ?? 0
      const preload = Math.min(64 * 1024 * 1024, Math.max(8 * 1024 * 1024, Math.round((br / 8) * 20)))
      const headers = api.streamHeaders()
      const loader = cacheLoaderRef.current
      let loadSource: string | MemoryCacheIOLoader = src.url
      if (src.kind === 'direct' && loader) {
        // 看门狗 reload 保留已缓存分块:先让 player.stop() 触发 loader.stop() 时不清理缓存,
        // 再复位读取状态并复用同一个 MemoryCacheIOLoader,避免恢复播放时整段重新下载。
        loader.preserveCacheForReload()
        try {
          if (Number(player.getStatus?.() ?? 0) !== 0) await player.stop(true)
        } finally {
          loader.cancelReloadPreservation()
        }
        loader.reviveForReload()
        loadSource = loader
      } else {
        try {
          if (Number(player.getStatus?.() ?? 0) !== 0) await player.stop(true)
        } catch { /* ignore */ }
      }
      await player.load(loadSource as never, {
        ...(src.ext ? { ext: src.ext } : {}),
        ...(src.kind === 'direct' ? { maxProbeDuration: 15 } : {}),
        http: { headers },
        ioLoaderOptions: {
          preload,
          retryCount: 30,
          retryInterval: 2,
          readTimeout: 20,
        },
      } as never)
      await attachSubtitles()
      setReloadNonce((n) => n + 1)
      if (atSec > 0) {
        void player.seek(BigInt(Math.round(atSec * 1000))).catch(() => {})
        window.setTimeout(() => {
          const p = playerRef.current
          if (!p || reloadingRef.current) return
          if (!gotFirstFrameRef.current) return
          const nowSec = Number(p.currentTime ?? 0) / 1000
          const jumpedBack = atSec > 15 && nowSec < 2
          if (jumpedBack || Math.abs(nowSec - atSec) > 15) {
            console.warn(`[reload] 恢复位置未生效(${nowSec.toFixed(1)}s ≠ ${atSec.toFixed(1)}s),重新 seek`)
            void p.seek(BigInt(Math.round(atSec * 1000))).catch(() => {})
          }
        }, 2500)
      }
      smartPlay()
    } catch { /* 失败则等下个周期再试 */ } finally {
      reloadingRef.current = false
    }
  }, [attachSubtitles, smartPlay, api])
  hardReloadRef.current = hardReload

  useEffect(() => {
    if (status !== 'ready') return
    const stall = { lastSec: 0, lastTs: 0, count: 0, reloadedAt: 0 }
    const audio = { count: 0, lastAt: 0 }
    const timer = setInterval(() => {
      const player = playerRef.current
      if (!player || pausedRef.current || !startedRef.current) return
      const sec = Number(player.currentTime ?? 0) / 1000
      const now = Date.now()
      if (stall.lastTs && Math.abs(sec - stall.lastSec) < 0.5 && now - stall.lastTs > 4000) {
        stall.count += 1
        if (stall.count >= 2 && now - stall.reloadedAt > 60_000) {
          stall.count = 0
          stall.reloadedAt = now
          console.warn(`[player] 视频停滞,重载 @ ${sec.toFixed(1)}s`)
          void hardReload(sec)
        }
      } else {
        stall.lastSec = sec
        stall.lastTs = now
      }
      const hasAudio = !audioSilentRef.current && selectedAudioRef.current?.index !== undefined
      if (hasAudio && !audioAliveRef.current && !pausedRef.current && now - readyAtRef.current > 300_000 && now - audio.lastAt > 60_000) {
        audio.lastAt = now
        console.warn('[player] 5 分钟无音频渲染,软重载恢复')
        void hardReload(sec)
      }
      // 首帧保护:硬解失败回退软件解码(WASM)后，libmedia 需要等待下一个关键帧。
      // 若音频时钟在走但视频解码/渲染计数停滞且首帧始终未出，主动 seek 到当前时间，
      // 让解封装器立刻返回附近关键帧，避免 Edge 上长达 10~30s 的黑屏/卡顿。
      const rec = firstFrameRecoveryRef.current
      if (!rec.tried && startedRef.current && !gotFirstFrameRef.current && !pausedRef.current && sec > 1.5) {
        const hasVideo = (msRef.current?.MediaStreams ?? []).some((x) => x.Type === 'Video')
        if (hasVideo) {
          try {
            const st = player.getStats?.() as
              | { width?: unknown; videoFrameRenderCount?: unknown; videoFrameDecodeCount?: unknown }
              | undefined
            const width = Number(st?.width ?? 0)
            const renderCount = Number(st?.videoFrameRenderCount ?? 0)
            const decCount = Number(st?.videoFrameDecodeCount ?? 0)
            if (width === 0 && renderCount === 0) {
              if (decCount !== rec.lastDec) {
                rec.lastDec = decCount
                rec.lastChangeAt = now
              } else if (rec.lastChangeAt > 0 && now - rec.lastChangeAt >= 3500) {
                rec.tried = true
                // 如果已经解码了多帧但仍然 0 渲染，更可能是 WebGL 上下文丢失/为空而非等待关键帧
                if (decCount >= 10) {
                  console.warn(`[player] 已解码 ${decCount} 帧但 0 渲染，疑似 WebGL 渲染上下文失效，跳过无意义的重复 seek`)
                  setPlaybackNotice('视频渲染上下文(WebGL)不可用或已丢失，请刷新页面后重试。')
                } else {
                  console.warn(
                    `[player] 首帧未出且视频解码计数停滞(${decCount}),可能是硬件解码回退后等待关键帧; 触发一次定位 seek @ ${sec.toFixed(1)}s`,
                  )
                  seekCtl.commit(sec)
                }
              }
            }
          } catch { /* ignore */ }
        }
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [status, src, hardReload, seekCtl])

  // ---------- 控制处理 ----------
  const togglePlay = useCallback(() => {
    const player = playerRef.current
    if (!player) return
    if (pausedRef.current) {
      void player.play().catch(() => {})
      pausedRef.current = false
      setPaused(false)
    } else {
      player.pause()
      pausedRef.current = true
      setPaused(true)
    }
  }, [])

  const commitSeek = useCallback((targetSec: number) => {
    seekCtl.commit(targetSec)
  }, [seekCtl])

  const seekBy = useCallback((delta: number) => {
    const player = playerRef.current
    const actual = player ? Number(player.currentTime ?? 0) / 1000 : cur
    seekCtl.seekBy(delta, actual)
  }, [seekCtl, cur])

  const changeVolume = useCallback((v: number) => {
    const player = playerRef.current
    if (!player) return
    player.setVolume(v)
    setVolume(v)
    setMuted(v === 0)
    try { localStorage.setItem('ewp/volume', String(v)) } catch { /* ignore */ }
  }, [])

  const toggleMute = useCallback(() => {
    const player = playerRef.current
    if (!player) return
    if (muted) {
      const v = Number(localStorage.getItem('ewp/volume') ?? 1) || 1
      player.setVolume(v)
      setVolume(v)
      setMuted(false)
    } else {
      player.setVolume(0)
      setMuted(true)
    }
  }, [muted])

  const changeRate = useCallback((r: number) => {
    const player = playerRef.current
    if (!player) return
    rateRef.current = r
    player.setPlaybackRate(r)
    setRate(r)
  }, [])

  const startBoost = useCallback(() => {
    const player = playerRef.current
    if (!player || boostRef.current) return
    boostRef.current = true
    preBoostRateRef.current = rateRef.current || 1
    player.setPlaybackRate(TEMP_RATE)
    setRate(TEMP_RATE)
    setBoost(true)
  }, [])

  const endBoost = useCallback(() => {
    if (!boostRef.current) return
    boostRef.current = false
    const player = playerRef.current
    const r = preBoostRateRef.current || 1
    rateRef.current = r
    if (player) player.setPlaybackRate(r)
    setRate(r)
    setBoost(false)
  }, [])

  const kickResize = useCallback(() => {
    ;[60, 300, 800, 1500, 2500].forEach((d) => {
      window.setTimeout(() => {
        try { window.dispatchEvent(new Event('resize')) } catch { /* ignore */ }
        try {
          const surface = surfaceRef.current
          if (surface && !CAN_STREAM_RENDER) {
            const w = Math.round(surface.clientWidth || surface.getBoundingClientRect().width)
            const h = Math.round(surface.clientHeight || surface.getBoundingClientRect().height)
            if (w > 0 && h > 0) playerRef.current?.resize(w, h)
          }
          syncOverlayRect()
        } catch { /* ignore */ }
      }, d)
    })
  }, [syncOverlayRect])

  const tryLockLandscape = useCallback((attempt: number) => {
    const so = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }
    if (!so?.lock) {
      setForceLandscape(true)
      kickResize()
      return
    }
    so.lock('landscape')
      .then(() => { setForceLandscape(false); kickResize() })
      .catch(() => {
        // 移动端浏览器(如国内内核/夸克/UC/部分 Chrome)若拒绝方向锁，最多快速重试 1 次即立刻切 CSS 横屏
        if (attempt >= 1) {
          setForceLandscape(true)
          kickResize()
          return
        }
        const t = window.setTimeout(() => tryLockLandscape(attempt + 1), 150)
        orientRetryRef.current.push(t)
      })
  }, [kickResize])

  const clearOrientRetry = useCallback(() => {
    orientRetryRef.current.forEach((t) => window.clearTimeout(t))
    orientRetryRef.current = []
  }, [])

  const escalateToMSE = useCallback((reason: string) => {
    if (CAN_STREAM_RENDER) return
    if (useMseRef.current) return
    useMseRef.current = true
    demuxErrCountRef.current = 0
    vDeadReloadCountRef.current = 0
    const sec = Number(playerRef.current?.currentTime ?? 0) / 1000
    if (sec > 10) resumeSecRef.current = sec - 0.5
    reportFatal('已切换兼容解码通道(MSE)并重新建立会话: ' + reason)
    setResolveNonce((n) => n + 1)
  }, [])
  escalateRef.current = escalateToMSE

  // 手机端：点击“全屏”按钮时若已在 CSS 模拟横屏态，再点一次直接退出，不再重复进全屏
  const forceLandscapeRef = useRef(false)
  useEffect(() => { forceLandscapeRef.current = forceLandscape }, [forceLandscape])
  const toggleFullscreen = useCallback(() => {
    const el = shellRef.current as (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null
    const doc = document as Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void }
    const isFs = Boolean(document.fullscreenElement || doc.webkitFullscreenElement)
    try {
      if (isFs || forceLandscapeRef.current) {
        clearOrientRetry()
        setForceLandscape(false)
        kickResize()
        try { (screen.orientation as ScreenOrientation & { unlock?: () => void }).unlock?.() } catch { /* ignore */ }
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
        else if (doc.webkitFullscreenElement) void Promise.resolve(doc.webkitExitFullscreen?.()).catch(() => {})
        return
      }
      const req = el?.requestFullscreen?.bind(el) ?? el?.webkitRequestFullscreen?.bind(el)
      if (!req) {
        // iOS Safari 等不支持 Fullscreen API：直接走 CSS 模拟横屏
        setForceLandscape(true)
        kickResize()
        return
      }
      const so = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }
      Promise.resolve(req()).then(() => {
        // 立刻尝试原生横屏锁定(不能等太久，否则丢失用户手势授权)；失败则秒切 CSS 横屏
        if (so?.lock) {
          so.lock('landscape')
            .then(() => { setForceLandscape(false); kickResize() })
            .catch(() => tryLockLandscape(0))
        } else {
          setForceLandscape(true)
          kickResize()
        }
      }).catch(() => {
        // 全屏 API 被移动端浏览器拒绝时静默降级为 CSS 模拟横屏
        setForceLandscape(true)
        kickResize()
      })
    } catch {
      setForceLandscape(true)
      kickResize()
    }
  }, [tryLockLandscape, clearOrientRetry, kickResize])

  const selectAudio = useCallback(async (id: number) => {
    const player = playerRef.current
    if (!player) return
    const streams = (player.getStreams?.() ?? []) as unknown as Array<{ id: number; index?: number; mediaType?: string }>
    const target = streams.find((s) => s.id === id)
    const em = msRef.current?.MediaStreams?.find(
      (x) => x.Type === 'Audio' && target?.index !== undefined && x.Index === target.index,
    )
    if (em && !isAudioCodecLocallyDecodable(em.Codec, em.Profile)) {
      const msg = `音轨 #${em.Index}（${em.Codec ?? '未知'}${em.Profile ? ` ${em.Profile}` : ''}）无法本地解码，严格零转码模式不可切换到该音轨。`
      setPlaybackNotice(msg)
      console.warn('[player] blocked unsupported audio switch', msg)
      return
    }
    try {
      await player.selectAudio(id)
      setSelectedAudioId(id)
      if (em) {
        selectedAudioRef.current = {
          index: em.Index,
          codec: em.Codec,
          channels: em.Channels,
          language: em.Language,
          title: em.DisplayTitle ?? em.Title,
        }
        audioSilentRef.current = false
      }
      setPlaybackNotice('')
    } catch (e) {
      console.warn('[player] 音轨切换失败', e)
    }
  }, [])

  const armHide = useCallback(() => {
    const coarse = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = window.setTimeout(() => {
      if (!pausedRef.current) setShowControls(false)
    }, coarse ? 8000 : 3000)
  }, [])

  // 监测实际加载的视频解码器 WASM 资源(供诊断面板准确区分 WebCodecs 硬解 vs WASM 软解，
  // 并在运行时把 WebCodecs 实际回退的编码规格写入会话负缓存，避免切集/重载反复失败)
  useEffect(() => {
    const scanUrl = (url: string) => {
      const m = /\/wasm\/decode\/([a-z0-9_]+)(?:-[a-z0-9]+)?\.wasm/i.exec(url)
      if (!m) return
      const name = m[1].toLowerCase()
      const cid = VIDEO_CODEC_ID[name]
      if (cid !== undefined && VIDEO_CODEC_IDS.has(cid)) {
        WASM_VDEC_USED.add(cid)
        const v0 = (msRef.current?.MediaStreams ?? []).find((x) => x.Type === 'Video')
        if (v0 && VIDEO_CODEC_ID[(v0.Codec ?? '').toLowerCase()] === cid) {
          markWebCodecsUnsupported({
            codec: v0.Codec,
            profile: v0.Profile,
            level: (v0 as { Level?: number }).Level,
            bitDepth: v0.BitDepth,
            width: v0.Width,
            height: v0.Height,
          })
        }
      }
    }
    try {
      for (const entry of performance.getEntriesByType('resource')) {
        scanUrl(entry.name)
      }
    } catch { /* ignore */ }
    if (typeof PerformanceObserver === 'undefined') return
    let obs: PerformanceObserver | null = null
    try {
      obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) scanUrl(entry.name)
      })
      obs.observe({ type: 'resource', buffered: true })
    } catch { /* ignore */ }
    return () => {
      try { obs?.disconnect() } catch { /* ignore */ }
    }
  }, [src])

  useEffect(() => {
    if (status !== 'ready') return
    const surface = surfaceRef.current
    if (!surface) return
    const detach = attachMobileGestures(surface, {
      onSingleTap: () => {
        setShowControls((v) => {
          if (!v) armHide()
          else if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
          return !v
        })
      },
      onDoubleTap: (zone) => {
        setShowControls(true)
        armHide()
        const c = curRef.current
        const d = durRef.current
        if (zone === 'l') { commitSeek(Math.max(0, c - 10)); flashSeek('l') }
        else if (zone === 'r') { commitSeek(Math.min(d || 1e9, c + 10)); flashSeek('r') }
        else togglePlay()
      },
      onLongPressStart: () => startBoost(),
      onLongPressEnd: () => endBoost(),
      onVolume: (f) => changeVolume(f),
      onBrightness: () => { /* 亮度遮罩由手势模块内部渲染 */ },
      onScrubPreview: (deltaSec) => setCur(Math.max(0, Math.min(durRef.current || 1e9, curRef.current + deltaSec))),
      onScrubCommit: (deltaSec) => commitSeek(Math.max(0, Math.min(durRef.current || 1e9, curRef.current + deltaSec))),
      getVolume: () => volumeRef.current,
    })
    return detach
  }, [status, armHide, commitSeek, startBoost, endBoost, changeVolume, togglePlay, flashSeek])

  useEffect(() => {
    if (status !== 'ready') return
    let lock: WakeLockSentinel | null = null
    let released = false
    const acquire = async () => {
      try {
        if (!released && navigator.wakeLock && !lock) lock = await navigator.wakeLock.request('screen')
      } catch { /* ignore */ }
    }
    const onVis = () => {
      if (document.visibilityState === 'visible' && !pausedRef.current) { lock = null; void acquire() }
    }
    void acquire()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      released = true
      try { lock?.release?.() } catch { /* ignore */ }
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [status])

  // 按新的「双语/仅中文 + 字号」偏好重新生成某条文本字幕轨并装载为新内核流
  const swapTrackSub = useCallback(async (embyIndex: number, nextStrip: boolean, nextSize: SubtitleSizePreset): Promise<number | null> => {
    if (CAN_STREAM_RENDER) {
      applyFallbackSubTrack(embyIndex, nextStrip, nextSize)
      return 0
    }
    const player = playerRef.current
    const itemRaw = rawSubsRef.current.find((x) => x.embyIndex === embyIndex)
    if (!player || !itemRaw) return null
    const sig = subPrefSig(nextStrip, nextSize)
    const cacheKey = `${embyIndex}|${sig}`
    const cachedId = extSubVariantIdRef.current.get(cacheKey)
    if (cachedId !== undefined) {
      extSubStreamIdOfRef.current.set(embyIndex, cachedId)
      itemRaw.sig = sig
      return cachedId
    }
    const content = toFixedFormatAss(itemRaw.raw, itemRaw.resX, itemRaw.resY, {
      stripBilingual: nextStrip,
      sizePreset: nextSize,
    })
    const file = new File([content], `subtitle-${embyIndex}-${nextStrip ? 'cn' : 'bi'}-${nextSize}.ass`, {
      type: 'text/plain;charset=utf-8',
    })
    const snap = () =>
      new Set(
        (player.getStreams?.() ?? [])
          .filter((x) => String((x as { mediaType?: string }).mediaType ?? '').toLowerCase() === 'subtitle')
          .map((x) => (x as { id: number }).id),
      )
    const before = snap()
    try {
      await player.loadExternalSubtitle({ source: file, lang: itemRaw.lang, title: itemRaw.title })
      const after = snap()
      const newId = [...after].find((id) => !before.has(id))
      if (newId === undefined) return null
      extSubStreamIdOfRef.current.set(embyIndex, newId)
      extSubVariantIdRef.current.set(cacheKey, newId)
      itemRaw.sig = sig
      return newId
    } catch (e) {
      console.warn('[subtitle] 偏好热切换失败', e)
      return null
    }
  }, [applyFallbackSubTrack])

  const reloadSubPrefs = useCallback(async (nextStrip: boolean, nextSize: SubtitleSizePreset) => {
    setBilingualStripPref(nextStrip)
    setSubtitleSizePref(nextSize)
    setStripBilingual(nextStrip)
    setSubSize(nextSize)
    if (pgsActiveRef.current) {
      // PGS 位图字幕的字号缩放由 Canvas 渲染循环响应 subSize 立即重绘，双语拆分仅适用文本字幕
      armHide()
      return
    }
    if (CAN_STREAM_RENDER) {
      const cur = preferredSubEmbyRef.current
      if (cur >= 0) applyFallbackSubTrack(cur, nextStrip, nextSize)
      setSubOn(true)
      armHide()
      return
    }
    const player = playerRef.current
    if (!player) return
    const newId = await swapTrackSub(preferredSubEmbyRef.current, nextStrip, nextSize)
    if (newId !== null) {
      const res = await selectSubtitleChecked(player as unknown as SubtitlePlayerLike, newId)
      if (res.ok) {
        player.setSubtitleEnable(true)
        setSubOn(true)
        setSubtitleNotice('')
      } else {
        console.warn('[subtitle] 偏好更新后选轨失败:', { streamId: newId, currentId: res.selectedId, reason: res.reason })
        setSubtitleNotice(`字幕切换失败：${res.reason ?? '未知原因'}`)
      }
    }
    armHide()
  }, [armHide, swapTrackSub, applyFallbackSubTrack])

  const pickSubTrack = useCallback((embyIndex: number) => {
    const player = playerRef.current
    const ms = msRef.current
    if (!player) return
    const meta = (ms?.MediaStreams ?? []).find((x) => x.Type === 'Subtitle' && x.Index === embyIndex)
    const isBitmap = Boolean(meta && isBitmapSubtitleCodec(meta.Codec))

    if (isBitmap) {
      if (CAN_STREAM_RENDER) {
        setSubtitleNotice(`当前渲染模式不支持位图字幕（${meta?.Codec ?? 'PGS'}）。`)
        setOpenMenu(null)
        armHide()
        return
      }
      interface LibStreamLike {
        id: number
        index?: number
        codecparProxy?: { codecId?: unknown }
      }
      const streams = (player.getStreams?.() ?? []) as unknown as LibStreamLike[]
      const target = streams.find((s) => Number(s.index) === embyIndex)
      if (!target) {
        setSubtitleNotice(`位图字幕轨 ${embyIndex}（${meta?.Codec ?? '图形字幕'}）未被当前解封装器识别，无法显示。`)
        setOpenMenu(null)
        armHide()
        return
      }
      const codecId = Number(target.codecparProxy?.codecId)
      if (!isSubtitleCodecSupportedByKernel(player as unknown as SubtitlePlayerLike, codecId)) {
        setSubtitleNotice(`当前字幕轨 ${embyIndex}（${meta?.Codec ?? '位图字幕'}）不受本地播放内核支持，无法显示。`)
        setOpenMenu(null)
        armHide()
        return
      }
      preferredSubEmbyRef.current = embyIndex
      pgsDecoderRef.current?.reset()
      void (async () => {
        const res = await selectSubtitleChecked(player as unknown as SubtitlePlayerLike, target.id)
        if (playerRef.current !== player) return
        if (res.ok) {
          player.setSubtitleEnable(true)
          setSelectedSubEmby(embyIndex)
          setSubOn(true)
          setSubtitleNotice('')
          if (codecId === 94214) {
            pgsActiveRef.current = true
            setPgsActive(true)
          }
          console.info(`[subtitle] 切换到位图字幕轨 ${embyIndex} (streamId=${target.id}, codecId=${codecId})`)
        } else {
          console.warn('[subtitle] 位图字幕切换失败:', { embyIndex, streamId: target.id, currentId: res.selectedId, reason: res.reason })
          setSubtitleNotice(`字幕轨 ${embyIndex} 切换失败：${res.reason ?? '未知原因'}`)
        }
      })()
      setOpenMenu(null)
      armHide()
      return
    }

    // 切换回文本字幕时立即关闭 PGS canvas overlay
    pgsActiveRef.current = false
    setPgsActive(false)
    pgsDecoderRef.current?.reset()

    if (CAN_STREAM_RENDER) {
      preferredSubEmbyRef.current = embyIndex
      void (async () => {
        if (!rawSubsRef.current.some((x) => x.embyIndex === embyIndex) && meta && ms) {
          await fetchAndBuildTextSub(meta, ms)
        }
        applyFallbackSubTrack(embyIndex)
        setSelectedSubEmby(embyIndex)
        setSubOn(true)
      })()
      setOpenMenu(null)
      armHide()
      return
    }
    const applyTrack = (sid: number | undefined) => {
      preferredSubEmbyRef.current = embyIndex
      if (sid === undefined) {
        console.warn('[subtitle] 目标字幕轨没有可用内核流 id:', embyIndex)
        setSubtitleNotice(`字幕轨 ${embyIndex} 暂无可用字幕流，无法切换。`)
      } else {
        void (async () => {
          const res = await selectSubtitleChecked(player as unknown as SubtitlePlayerLike, sid)
          if (playerRef.current !== player) return
          if (res.ok) {
            player.setSubtitleEnable(true)
            setSelectedSubEmby(embyIndex)
            setSubOn(true)
            setSubtitleNotice('')
          } else {
            console.warn('[subtitle] 字幕切换失败:', { embyIndex, streamId: sid, currentId: res.selectedId, reason: res.reason })
            setSubtitleNotice(`字幕轨 ${embyIndex} 切换失败：${res.reason ?? '未知原因'}`)
          }
        })()
      }
      setOpenMenu(null)
      armHide()
    }
    // 尚未按需下载过该文本轨:点击时先尝试按需抓取；若被 CORS 拦截或抓取失败，直接回退容器内嵌文本字幕流
    const itemRaw = rawSubsRef.current.find((x) => x.embyIndex === embyIndex)
    const fallbackToEmbeddedText = () => {
      interface LibStreamLike { id: number; index?: number; mediaType?: string; codecparProxy?: { codecId?: unknown } }
      const streams = (player.getStreams?.() ?? []) as unknown as LibStreamLike[]
      const embedded = streams.find(
        (s) =>
          String(s.mediaType ?? '').toLowerCase() === 'subtitle' &&
          Number(s.index) === embyIndex &&
          isSubtitleCodecSupportedByKernel(player as unknown as SubtitlePlayerLike, s.codecparProxy?.codecId),
      )
      if (embedded) {
        console.info(`[subtitle] 轨 ${embyIndex} 改用容器内嵌文本字幕流 (streamId=${embedded.id})`)
        applyTrack(embedded.id)
        return true
      }
      return false
    }
    if (!itemRaw && meta && ms) {
      setOpenMenu(null)
      armHide()
      if (subHttpBlockedRef.current && fallbackToEmbeddedText()) return
      void (async () => {
        const built = await fetchAndBuildTextSub(meta, ms)
        if (playerRef.current !== player) return
        if (!built) {
          if (!fallbackToEmbeddedText()) {
            setSubtitleNotice(`字幕轨 ${embyIndex} 加载失败（服务器可能拦截跨域字幕请求，且容器内未找到对应内嵌轨）。`)
          }
          return
        }
        const snap = () =>
          new Set(
            (player.getStreams?.() ?? [])
              .filter((x) => String((x as { mediaType?: string }).mediaType ?? '').toLowerCase() === 'subtitle')
              .map((x) => (x as { id: number }).id),
          )
        const before = snap()
        try {
          await player.loadExternalSubtitle(built)
          const after = snap()
          const newId = [...after].find((id) => !before.has(id))
          if (newId !== undefined) {
            extSubStreamIdOfRef.current.set(embyIndex, newId)
            extSubVariantIdRef.current.set(`${embyIndex}|${subPrefSig(getBilingualStripPref(), getSubtitleSizePref())}`, newId)
            applyTrack(newId)
          } else if (!fallbackToEmbeddedText()) {
            applyTrack(undefined)
          }
        } catch (e) {
          console.warn('[subtitle] 按需装载字幕轨失败:', embyIndex, e)
          if (!fallbackToEmbeddedText()) setSubtitleNotice(`字幕轨 ${embyIndex} 加载失败。`)
        }
      })()
      return
    }
    const curSig = subPrefSig(getBilingualStripPref(), getSubtitleSizePref())
    // 该轨是按旧偏好生成的:先按当前偏好重新生成并装载新流,再选中
    if (itemRaw && itemRaw.sig !== curSig) {
      void (async () => {
        const newId = await swapTrackSub(embyIndex, getBilingualStripPref(), getSubtitleSizePref())
        if (newId !== null) applyTrack(newId)
        else applyTrack(extSubStreamIdOfRef.current.get(embyIndex))
      })()
      return
    }
    applyTrack(extSubStreamIdOfRef.current.get(embyIndex))
  }, [armHide, swapTrackSub, applyFallbackSubTrack, fetchAndBuildTextSub])

  const closeSub = useCallback(() => {
    if (!CAN_STREAM_RENDER) playerRef.current?.setSubtitleEnable(false)
    pgsActiveRef.current = false
    setPgsActive(false)
    setSubOn(false)
    setOpenMenu(null)
    armHide()
  }, [armHide])

  useEffect(() => {
    const wake = () => {
      setShowControls(true)
      armHide()
    }
    wake()
    const el = shellRef.current
    const coarseDev = typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches
    const onMove = () => wake()
    const onTouch = (e: TouchEvent) => {
      const t = e.target as HTMLElement | null
      if (t?.closest('.ui-controls, .ui-top')) wake()
    }
    if (!coarseDev) el?.addEventListener('mousemove', onMove)
    el?.addEventListener('touchstart', onTouch, { passive: true })
    return () => {
      if (!coarseDev) el?.removeEventListener('mousemove', onMove)
      el?.removeEventListener('touchstart', onTouch)
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
    }
  }, [status, armHide])

  const fmt = (t: number) => {
    if (!isFinite(t) || t < 0) return '0:00'
    const h = Math.floor(t / 3600)
    const m = Math.floor((t % 3600) / 60)
    const sec = Math.floor(t % 60)
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
  }

  // 右上角实时下载速度 + 进度条缓存进度(独立于统计面板,始终每 500ms 采样一次)
  useEffect(() => {
    if (status !== 'ready') {
      liveRxRef.current = null
      cacheAnchorRef.current = null
      setLiveRateText('↓ 0 KB/s')
      setBufPct(0)
      setCacheSegs([])
      return
    }
    const updateSmoothedRate = (
      bytes: number,
      now: number,
      loader: MemoryCacheIOLoader | null,
      activeFetching: boolean,
    ) => {
      let state = liveRxRef.current
      if (!state || state.loader !== loader || (state.samples.length > 0 && bytes < state.samples[state.samples.length - 1].bytes)) {
        state = { samples: [{ bytes, t: now }], lastActiveBps: 0, lastActiveAt: 0, loader }
        liveRxRef.current = state
        setLiveRateText(loader && !activeFetching && loader.getCacheBytes() > 0 ? '已缓冲' : '↓ 0 KB/s')
        return
      }
      state.samples.push({ bytes, t: now })
      // 保留最近 2.5 秒的滑动窗口，消除突发 Range 拉流造成的“0 KB/s ↔ 40 MB/s”剧烈抖动
      while (state.samples.length > 2 && now - state.samples[0].t > 2500) {
        state.samples.shift()
      }
      const first = state.samples[0]
      const dt = (now - first.t) / 1000
      const delta = Math.max(0, bytes - first.bytes)
      const bps = dt > 0.15 ? delta / dt : 0
      if (bps > 1024) {
        state.lastActiveBps = bps
        state.lastActiveAt = now
        setLiveRateText(formatRateText(bps))
        return
      }
      if (activeFetching) {
        // 正在发请求但本窗口刚起步：短时保留最近速度，超过 3s 无字节再显示 0 KB/s
        const shown = now - state.lastActiveAt < 3000 ? state.lastActiveBps : 0
        setLiveRateText(formatRateText(shown))
      } else if (loader && loader.getCacheBytes() > 0) {
        setLiveRateText('已缓冲')
      } else {
        setLiveRateText('↓ 0 KB/s')
      }
    }

    const collect = () => {
      const ui = playerRef.current
        const now = performance.now()
        const ms = msRef.current
        let d = durRef.current
        if (!(d > 0)) {
          try {
            const gd = Number(ui?.getDuration?.() ?? 0) / 1000
            if (Number.isFinite(gd) && gd > 0) d = gd
          } catch { /* ignore */ }
        }
        if (!(d > 0) && ms?.RunTimeTicks && ms.RunTimeTicks > 0) {
          d = ms.RunTimeTicks / 10_000_000
        }
        const size = Number(ms?.Size ?? 0)
      const streams = ms?.MediaStreams ?? []
      const bitrate = streams.reduce((acc, x) => acc + Number((x as { BitRate?: number }).BitRate ?? 0), 0)
      const bytesPerSec = size > 0 && d > 0 ? size / d : bitrate > 0 ? bitrate / 8 : 0

      // ---------- 内存缓存 Loader:真实网络速率 + 多段缓存区间 ----------
      const loader = cacheLoaderRef.current
      if (loader) {
        updateSmoothedRate(loader.getNetBytes(), now, loader, loader.isFetching())
        setBufPct(0)

        if (!(d > 0)) {
          // hardReload / stop 瞬间 duration 可能短暂归零，不清空已有缓存条，等下一次有效采样
          return
        }
        const loaderTotal = loader.getTotalSize() ?? 0
        const totalBytes = loaderTotal > 0 ? loaderTotal : size > 0 ? size : bytesPerSec > 0 ? bytesPerSec * d : 0
        const raw = loader.getCachedRanges()
        const lockTarget = seekCtl.getLockTarget()
        const rawCurSec = Number(ui?.currentTime ?? 0) / 1000
        const curSec = Math.max(0, Math.min(d, lockTarget ?? (Number.isFinite(rawCurSec) ? rawCurSec : curRef.current)))
        const curPct = (curSec / d) * 100

        // 同时统计 libmedia 内部已解封装进入播放队列的缓冲时长(videoPacketQueueLength / fps)：
        // MemoryCacheIOLoader 的分块缓存反映文件级 Range 缓冲；libmedia 队列反映已经读入解码器的 20s 预读缓冲。
        // 两者取并集，彻底避免“内存缓存刚好被解封装读走、或快进/快退后新区间刚开始拉取时”白点右侧出现空白。
        let queueBufSec = 0
        try {
          const stq = ui?.getStats?.() as {
            videoPacketQueueLength?: unknown
            audioPacketQueueLength?: unknown
            videoEncodeFramerate?: unknown
            videoRenderFramerate?: unknown
          } | undefined
          const vq = Number(stq?.videoPacketQueueLength ?? 0)
          const fpsHint = Number(stq?.videoEncodeFramerate ?? 0) || Number(stq?.videoRenderFramerate ?? 0) || 24
          if (vq > 0 && fpsHint > 0) queueBufSec = Math.min(60, vq / Math.max(10, Math.min(120, fpsHint)))
        } catch { /* ignore */ }

        const segs: Array<{ l: number; w: number }> = []
        if (totalBytes > 0 && raw.length) {
          const posByte = Math.max(0, Math.min(totalBytes, loader.getCurrentPos()))
          const isSeekingNow = lockTarget !== null || Number(ui?.getStatus?.() ?? 0) === 9

          // 校验 posByte 与 curSec 是否在合理比例范围内（防止 seek 瞬间 posByte 还在旧位置或文件头/尾部 Cues）：
          const timeRatio = curSec / d
          const byteRatio = posByte / totalBytes
          const activeRange =
            raw.find((r) => posByte >= r.start && posByte <= r.end) ??
            raw.find((r) => posByte >= r.start - 4 * 1024 * 1024 && posByte <= r.end + 4 * 1024 * 1024)
          const ratioPlausible = Math.abs(byteRatio - timeRatio) < 0.35
          const posReasonable = posByte > 0 && posByte < totalBytes && (posByte > totalBytes * 0.01 || curSec < 30)

          if (!isSeekingNow && activeRange && curSec > 0.5 && curSec < d - 0.5 && posReasonable && ratioPlausible) {
            cacheAnchorRef.current = { sec: curSec, byte: posByte }
          }

          const anchor = !isSeekingNow && activeRange && posReasonable && ratioPlausible
            ? { sec: curSec, byte: posByte }
            : cacheAnchorRef.current

          const hasValidAnchor = Boolean(
            anchor &&
            anchor.sec > 0.5 &&
            anchor.sec < d - 0.5 &&
            anchor.byte > 0 &&
            anchor.byte < totalBytes &&
            Math.abs(anchor.byte / totalBytes - anchor.sec / d) < 0.35,
          )
          const anchorPct = hasValidAnchor ? (anchor!.sec / d) * 100 : 0
          const anchorByte = hasValidAnchor ? anchor!.byte : 0
          const byteToPct = (b: number): number => {
            const clamped = Math.max(0, Math.min(totalBytes, b))
            if (!hasValidAnchor) return (clamped / totalBytes) * 100
            if (clamped <= anchorByte) return (clamped / anchorByte) * anchorPct
            return anchorPct + ((clamped - anchorByte) / (totalBytes - anchorByte)) * (100 - anchorPct)
          }

          for (const r of raw) {
            let l = byteToPct(r.start)
            let e = byteToPct(r.end)
            if (!Number.isFinite(l) || !Number.isFinite(e)) continue
            // 当前活动段(或白点右侧 1.5% 内的首个预读段)无缝贴合白点
            const isActive = !isSeekingNow && hasValidAnchor && activeRange && r === activeRange
            const nearRightOfThumb = !isSeekingNow && l > curPct && l - curPct <= 1.5 && e > curPct
            if (isActive || nearRightOfThumb) {
              if (l > curPct) l = curPct
              if (e < curPct) e = curPct
            }
            l = Math.max(0, Math.min(100, l))
            e = Math.max(0, Math.min(100, e))
            if (e - l < 0.05) {
              if (r.end - r.start >= 512 * 1024) e = Math.min(100, l + 0.35)
              else continue
            }
            segs.push({ l, w: e - l })
          }
        }

        // 把 libmedia 内部解封装队列的实时缓冲段并入 cacheSegs，保证只要播放器队列里有数据，
        // 白点右侧永远有一段紧贴的浅色缓存条，不会因为字节映射偏移或刚 seek 完而消失。
        if (queueBufSec > 0.5) {
          const qEnd = Math.min(100, ((curSec + queueBufSec) / d) * 100)
          if (qEnd > curPct) {
            segs.push({ l: curPct, w: Math.max(0.35, qEnd - curPct) })
          }
        }

        // 按起点排序并合并相邻/重叠段
        segs.sort((a, b) => a.l - b.l)
        const merged: Array<{ l: number; w: number }> = []
        for (const s of segs) {
          const e = Math.min(100, s.l + s.w)
          const last = merged[merged.length - 1]
          if (last && s.l <= last.l + last.w + 0.25) {
            last.w = Number((Math.max(last.l + last.w, e) - last.l).toFixed(2))
          } else if (merged.length < 120) {
            merged.push({ l: Number(s.l.toFixed(2)), w: Number((e - s.l).toFixed(2)) })
          }
        }
        setCacheSegs(merged)
        return
      }

      // ---------- 回退路径(libmedia 内置 FetchIOLoader:HLS/转码等) ----------
      const st = ui?.getStats?.()
      const rx = Number(st?.bufferReceiveBytes ?? 0)
      updateSmoothedRate(rx, now, null, true)
      setCacheSegs([])

      // 缓存进度(下载/解封装已读到的位置):
      // 优先用 MediaSource.Size 折算时间位置;没有 Size 时用视频+音频码率估算
      if (!(d > 0)) {
        setBufPct(0)
        return
      }
      let bufferedSec = 0
      if (bytesPerSec > 0) {
        bufferedSec = bufBaseSecRef.current + Math.max(0, rx - bufBaseBytesRef.current) / bytesPerSec
      } else {
        // 兜底:MSE 原生 <video> 的 buffered 区间
        const v = surfaceRef.current?.querySelector('video') as HTMLVideoElement | null
        if (v && v.buffered?.length) {
          try { bufferedSec = v.buffered.end(v.buffered.length - 1) } catch { bufferedSec = 0 }
        }
      }
      const c = Number(ui?.currentTime ?? 0) / 1000
      const end = Math.max(c, Math.min(d, bufferedSec))
      setBufPct(Math.min(1000, Math.round((end / d) * 1000)))
    }
    collect()
    const t = window.setInterval(collect, 500)
    return () => window.clearInterval(t)
  }, [status, seekCtl])

  useEffect(() => {
    if (!diagOpen || status !== 'ready') return
    const collect = () => {
      const ui = playerRef.current
      if (!ui) return
      const ms = msRef.current
      const st = ui.getStats?.()
      const streams = ((ui.getStreams?.() ?? []) as unknown as Array<{ codecparProxy?: { codecType?: unknown; channels?: unknown } }>)
      const vCount = streams.filter((x) => Number(x.codecparProxy?.codecType) === 0).length
      const aCount = streams.filter((x) => Number(x.codecparProxy?.codecType) === 1).length
      const emby = ms?.MediaStreams ?? []
      const vEm = emby.find((x) => x.Type === 'Video')
      const aEm = audioSilentRef.current
        ? undefined
        : emby.find((x) => x.Type === 'Audio' && x.Index === selectedAudioRef.current?.index)
      const srcMbps = ((vEm?.BitRate ?? 0) + (aEm?.BitRate ?? 0)) / 1_000_000
      const isMSE = !!surfaceRef.current?.querySelector('video')
      const rx = Number(st?.bufferReceiveBytes ?? 0)
      const now = performance.now()
      const prev = rxPrevRef.current
      let mbps = 0
      if (prev && now > prev.t && rx >= prev.bytes) {
        mbps = ((rx - prev.bytes) * 8) / ((now - prev.t) / 1000) / 1_000_000
      }
      rxPrevRef.current = { bytes: rx, t: now }
      const vMbps = isMSE ? mbps : Number(st?.videoBitrate ?? 0) / 1_000_000
      const aMbps = 0
      const mbpsTotal = isMSE ? mbps : vMbps + aMbps
      bitrateHistRef.current = [...bitrateHistRef.current.slice(-39), mbpsTotal]
      setDiag({
        container: (ms?.Container ?? 'MKV').toUpperCase(),
        vCount,
        aCount,
        sCount: emby.filter((x) => x.Type === 'Subtitle').length,
        vCodec: (vEm?.Codec ?? '—').toUpperCase(),
        width: Number(st?.width ?? vEm?.Width ?? 0),
        height: Number(st?.height ?? vEm?.Height ?? 0),
        fps: Number(st?.videoRenderFramerate ?? 0),
        aCodec: audioSilentRef.current ? '无声' : (aEm?.Codec ?? '—').toUpperCase(),
        aCh: audioSilentRef.current ? 0 : Number(aEm?.Channels ?? 0),
        aDec: Math.round(Number(st?.audioDecodeFramerate ?? 0)),
        aRen: Math.round(Number(st?.audioRenderFramerate ?? 0)),
        mbps: srcMbps > 0 ? srcMbps.toFixed(1) : mbpsTotal.toFixed(1),
        vMbps: vMbps.toFixed(1),
        aMbps: (aMbps * 1000).toFixed(0),
        pipeline: isMSE ? 'MSE' : 'WASM',
        dropped: Number(st?.videoFrameDropCount ?? 0),
        decodeLabel: isMSE
          ? '浏览器解码'
          : (vEm?.Codec && WASM_VDEC_USED.has(VIDEO_CODEC_ID[(vEm.Codec ?? '').toLowerCase()])
              ? 'WASM 软解'
              : 'WebCodecs 硬解'),
      })
    }
    collect()
    const t = setInterval(collect, 1000)
    return () => clearInterval(t)
  }, [diagOpen, status])

  useEffect(() => {
    if (!forceLandscape) return
    let mountedWithFs = Boolean(document.fullscreenElement)
    const onFsChange = () => {
      if (document.fullscreenElement) {
        mountedWithFs = true
      } else if (mountedWithFs) {
        clearOrientRetry()
        setForceLandscape(false)
      }
    }
    const onResize = () => {
      if (window.innerWidth > window.innerHeight) {
        setForceLandscape(false)
        kickResize()
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    window.addEventListener('resize', onResize)
    const t = window.setTimeout(kickResize, 120)
    return () => {
      window.clearTimeout(t)
      document.removeEventListener('fullscreenchange', onFsChange)
      window.removeEventListener('resize', onResize)
    }
  }, [forceLandscape, clearOrientRetry, kickResize])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      const player = playerRef.current
      if (!player) return
      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          e.preventDefault()
          togglePlay()
          break
        case 'ArrowLeft':
          commitSeek(Number(player.currentTime ?? 0) / 1000 - (e.shiftKey ? 60 : 10))
          break
        case 'ArrowRight':
          if (e.repeat) {
            startBoost()
          } else {
            commitSeek(Number(player.currentTime ?? 0) / 1000 + (e.shiftKey ? 60 : 10))
          }
          break
        case 'Escape':
          if (!document.fullscreenElement) goToDetail()
          break
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight') endBoost()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [goToDetail, commitSeek, startBoost, endBoost, togglePlay])

  // 无 WebGL MediaStream 软渲染模式:DOM overlay 绘制固定格式 ASS 字幕(该模式 libmedia 不建内置字幕渲染器)
  useEffect(() => {
    if (!CAN_STREAM_RENDER) return
    const overlay = subOverlayRef.current
    if (!overlay) return
    let raf = 0
    let lastKey = ''
    let topBox: HTMLDivElement | null = null
    let bottomBox: HTMLDivElement | null = null
    const ensureBoxes = () => {
      if (topBox && bottomBox && overlay.contains(topBox) && overlay.contains(bottomBox)) return
      overlay.textContent = ''
      topBox = document.createElement('div')
      bottomBox = document.createElement('div')
      topBox.style.cssText = 'position:absolute;left:0;right:0;display:flex;flex-direction:column;align-items:center;gap:2px;pointer-events:none;text-align:center;'
      bottomBox.style.cssText = 'position:absolute;left:0;right:0;display:flex;flex-direction:column;align-items:center;gap:2px;pointer-events:none;text-align:center;'
      overlay.appendChild(topBox)
      overlay.appendChild(bottomBox)
    }
    const buildLines = (box: HTMLDivElement, cues: FixedAssCue[], contentH: number, resY: number) => {
      box.textContent = ''
      for (const c of cues) {
        for (const l of c.lines) {
          const row = document.createElement('div')
          row.textContent = l.text
          row.style.fontFamily = "'思源黑体', 'Source Han Sans SC', sans-serif"
          row.style.fontWeight = '400'
          row.style.color = '#fff'
          row.style.lineHeight = '1.22'
          row.style.textShadow = '0 0 2px rgba(0,0,0,.95), 0 0 4px rgba(0,0,0,.85), 1px 1px 2px rgba(0,0,0,.9), -1px -1px 2px rgba(0,0,0,.9), 1px -1px 2px rgba(0,0,0,.9), -1px 1px 2px rgba(0,0,0,.9)'
          const px = Math.max(10, Math.round((l.fs * 0.69 * contentH) / resY))
          row.style.fontSize = `${px}px`
          row.style.whiteSpace = 'pre-wrap'
          box.appendChild(row)
        }
      }
    }
    const loop = () => {
      raf = requestAnimationFrame(loop)
      ensureBoxes()
      if (!topBox || !bottomBox) return
      const p = playerRef.current
      const t = p ? Number(p.currentTime ?? 0) / 1000 : 0
      const cues = fallbackSubCuesRef.current
      let bottom: FixedAssCue | null = null
      const tops: FixedAssCue[] = []
      if (cues.length > 0) {
        // cues 已按 start 升序排列:二分定位最后一个 start <= t 的下标，再向前扫描少量重叠窗口
        let lo = 0
        let hi = cues.length - 1
        let idx = -1
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          if (cues[mid].start <= t) {
            idx = mid
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        for (let i = idx; i >= 0 && i >= idx - 24; i--) {
          const c = cues[i]
          if (t >= c.start && t < c.end) {
            if (c.style === 'Sign') tops.push(c)
            else if (!bottom) bottom = c
          }
        }
        if (tops.length > 1) tops.reverse()
      }
      const visible = subOn && (bottom !== null || tops.length > 0)
      overlay.style.visibility = visible ? 'visible' : 'hidden'
      if (!visible) {
        lastKey = ''
        return
      }
      const overflowW = overlay.clientWidth || overlay.getBoundingClientRect().width
      const overflowH = overlay.clientHeight || overlay.getBoundingClientRect().height
      const sv = streamVideoRef.current
      let contentH = overflowH
      let offsetY = 0
      if (sv && sv.videoWidth > 0 && sv.videoHeight > 0) {
        const scale = Math.min(overflowW / sv.videoWidth, overflowH / sv.videoHeight)
        contentH = sv.videoHeight * scale
        offsetY = (overflowH - contentH) / 2
      }
      const resY = (bottom ?? tops[0])?.resY || 1080
      const marginV = Math.max(8, Math.round(contentH / 18))
      const topMargin = Math.max(8, Math.round(contentH / 24))
      bottomBox.style.bottom = `${Math.round(offsetY + marginV)}px`
      bottomBox.style.top = ''
      topBox.style.top = `${Math.round(offsetY + topMargin)}px`
      topBox.style.bottom = ''
      const cueKey = `${bottom?.id ?? ''}|${tops.map((c) => c.id).join(',')}|${Math.round(contentH)}`
      if (cueKey !== lastKey) {
        lastKey = cueKey
        buildLines(bottomBox, bottom ? [bottom] : [], contentH, resY)
        buildLines(topBox, tops, contentH, resY)
      }
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [status, subOn])

  // ---------- PGS 位图字幕桥接 + Canvas Overlay 渲染循环 ----------
  useEffect(() => {
    const decoder = new PgsDecoder()
    pgsDecoderRef.current = decoder
    const g = globalThis as unknown as Record<string, unknown>
    let pgsGen = 0
    let pgsChain: Promise<void> = Promise.resolve()

    const isZlibWrapped = (data: Uint8Array): boolean => {
      if (data.length < 3) return false
      const cmf = data[0]
      const flg = data[1]
      return (cmf & 0x0f) === 8 && (cmf >> 4) <= 7 && ((cmf << 8) + flg) % 31 === 0
    }
    const inflatePacket = async (data: Uint8Array): Promise<Uint8Array> => {
      // MKV 的 PGS 字幕轨常以 zlib 压缩存储(mkvmerge zlib content encoding)，
      // 解封装拿到的 AVPacket 以 0x78 开头；.sup 或未压缩 MKV 则是裸 PGS 段。
      if (!isZlibWrapped(data) || typeof DecompressionStream === 'undefined') return data
      try {
        const stream = new Blob([data as unknown as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate'))
        const buf = await new Response(stream).arrayBuffer()
        return new Uint8Array(buf)
      } catch (e) {
        console.warn('[pgs] zlib 解压失败，按原始包处理:', e)
        return data
      }
    }

    let loggedFirstPkt = false
    let loggedFirstDs = false

    g.__ewpPgsOpen = () => {
      pgsGen += 1
      loggedFirstPkt = false
      loggedFirstDs = false
      decoder.clearAll()
      pgsActiveRef.current = true
      setPgsActive(true)
      // 内核自动选中 PGS 轨(或用户切换 PGS)时默认显示字幕，避免首帧阶段因渲染器晚就绪导致 subOn 被置 false
      setSubOn(true)
      console.info('[pgs] PGS 客户端解码器已启用')
    }
    g.__ewpPgsPacket = (data: Uint8Array, ptsMs: number) => {
      const gen = pgsGen
      pgsChain = pgsChain
        .then(async () => {
          if (gen !== pgsGen) return
          const raw = await inflatePacket(data)
          if (gen !== pgsGen) return
          if (!loggedFirstPkt && raw.length > 0) {
            loggedFirstPkt = true
            console.info(`[pgs] 收到首个字幕包: rawLen=${raw.length}B (in=${data.length}B), ptsMs=${ptsMs}, head=0x${raw[0].toString(16)}`)
          }
          const ds = decoder.feedPacket(raw, ptsMs)
          if (ds && !ds.clear && !loggedFirstDs) {
            loggedFirstDs = true
            console.info(`[pgs] 首个 DisplaySet 解码成功: ${ds.screenWidth}x${ds.screenHeight}, items=${ds.items.length}, ptsMs=${ds.ptsMs}`)
          }
        })
        .catch((e) => console.warn('[pgs] 字幕包处理异常:', e))
    }
    g.__ewpPgsReset = () => {
      pgsGen += 1
      decoder.reset()
    }
    g.__ewpPgsFlush = () => {
      /* display sets already committed on END segment */
    }
    g.__ewpPgsClose = () => {
      pgsGen += 1
      decoder.clearAll()
      pgsActiveRef.current = false
      setPgsActive(false)
      const c = pgsCanvasRef.current
      if (c) {
        const ctx = c.getContext('2d')
        ctx?.clearRect(0, 0, c.width, c.height)
      }
    }
    return () => {
      pgsGen += 1
      delete g.__ewpPgsOpen
      delete g.__ewpPgsPacket
      delete g.__ewpPgsReset
      delete g.__ewpPgsFlush
      delete g.__ewpPgsClose
      decoder.clearAll()
      pgsDecoderRef.current = null
      pgsActiveRef.current = false
    }
  }, [])

  useEffect(() => {
    const canvas = pgsCanvasRef.current
    if (!canvas) return
    if (!pgsActive || !subOn || status !== 'ready') {
      const ctx = canvas.getContext('2d')
      ctx?.clearRect(0, 0, canvas.width, canvas.height)
      return
    }
    let raf = 0
    let lastKey = ''
    let loggedFirstPaint = false
    const loop = () => {
      raf = requestAnimationFrame(loop)
      const decoder = pgsDecoderRef.current
      const p = playerRef.current
      if (!decoder || !p) return
      const nowMs = Number(p.currentTime ?? 0)
      const ds = decoder.getActiveDisplaySet(nowMs)
      const cw = Math.max(1, Math.round(canvas.clientWidth || canvas.getBoundingClientRect().width))
      const ch = Math.max(1, Math.round(canvas.clientHeight || canvas.getBoundingClientRect().height))
      const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1))
      const pgsScale = PGS_SIZE_SCALE[subSize] ?? 1
      const key = `${ds?.id ?? 0}|${cw}x${ch}|${dpr}|${pgsScale}`
      if (key === lastKey) return
      lastKey = key
      const vStream = (msRef.current?.MediaStreams ?? []).find((x) => x.Type === 'Video')
      renderPgsToCanvas(canvas, ds, cw, ch, vStream?.Width ?? 0, vStream?.Height ?? 0, pgsScale)
      if (ds && !ds.clear && ds.items.length > 0 && !loggedFirstPaint) {
        loggedFirstPaint = true
        console.info(`[pgs] 首次绘制字幕到 Canvas: ${cw}x${ch}, items=${ds.items.length}, ptsMs=${ds.ptsMs}, nowMs=${Math.round(nowMs)}`)
      }
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [pgsActive, subOn, status, subSize])

  return (
    <div
      ref={shellRef}
      className={`ui-player-page ${forceLandscape ? 'ui-force-landscape' : ''} ${!showControls && status === 'ready' && !paused ? 'ui-hide-cursor' : ''}`}
      onPointerMove={(e) => {
        // 仅响应真实鼠标移动！手机触屏点一下会合成一个兼容 mousemove 事件，
        // 此前 onMouseMove 会先触发 setShowControls(true)，260ms 后 onSingleTap 再取反成 false，
        // 导致手机点一下屏幕控制栏“闪一下就消失”。
        if (e.pointerType !== 'mouse') return
        setShowControls(true)
        armHide()
      }}
    >
      {item && (
        <div className={`ui-top ${!showControls && status === 'ready' && !paused ? 'ui-hidden' : ''}`}>
          <button className="back-pill" onClick={goToDetail}>← 返回</button>
          <span className="ui-title">
            {item.Type === 'Episode' && item.SeriesName
              ? `${item.SeriesName} 第${item.ParentIndexNumber ?? '?'}季 第${item.IndexNumber ?? '?'}集 ${item.Name}`
              : item.Name}
          </span>
          <div className="ui-top-status">
            <span className="ui-live-rate" title="实时下载速度">
              <i className="ui-live-dot" />
              {liveRateText}
            </span>
            {badge && (
              <button
                type="button"
                className={`ui-badge ${diagOpen ? 'ui-active' : ''}`}
                onClick={(e) => { e.stopPropagation(); setDiagOpen((v) => !v) }}
                title="点击开关播放链路统计"
              >
                {badge}
              </button>
            )}
          </div>
        </div>
      )}
      <div
        className="ui-surface"
        ref={surfaceRef}
        onClick={() => {
          if (audioRecoveringRef.current) {
            audioRecoveringRef.current = false
            armHide()
            return
          }
          if (!coarsePointerRef.current) togglePlay()
        }}
        onDoubleClick={toggleFullscreen}
      />
      <div className="ui-stream-subs" ref={subOverlayRef} aria-hidden="true" />
      <canvas
        ref={pgsCanvasRef}
        aria-hidden="true"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          pointerEvents: 'none',
          zIndex: 6,
          visibility: pgsActive && subOn ? 'visible' : 'hidden',
        }}
      />
      {(playbackNotice || loaderNotice || subtitleNotice) && status === 'ready' && (
        <div
          style={{
            position: 'absolute',
            top: '64px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 18,
            maxWidth: '78%',
            padding: '6px 12px',
            borderRadius: '8px',
            background: 'rgba(0,0,0,0.72)',
            color: '#fff',
            fontSize: '12px',
            lineHeight: 1.5,
            pointerEvents: 'none',
            textAlign: 'center',
          }}
        >
          {[playbackNotice, loaderNotice, subtitleNotice].filter(Boolean).join(' · ')}
        </div>
      )}
      {status === 'ready' && (
        <div className={`gx-center-controls ${!showControls && !paused ? 'ui-hidden' : ''}`}>
          <button
            className="gx-center-btn side"
            onClick={(e) => { e.stopPropagation(); seekBy(-10) }}
            title="快退 10 秒 (←)"
          >{I.back10}</button>
          <button
            className="gx-center-btn main"
            onClick={(e) => { e.stopPropagation(); togglePlay() }}
            title="播放 / 暂停 (Space)"
          >{paused ? I.play : I.pause}</button>
          <button
            className="gx-center-btn side"
            onClick={(e) => {
              e.stopPropagation()
              if (fwdHeldRef.current) { fwdHeldRef.current = false; return }
              seekBy(10)
            }}
            onPointerDown={(e) => {
              e.stopPropagation()
              fwdHeldRef.current = false
              if (fwdHoldTimerRef.current) window.clearTimeout(fwdHoldTimerRef.current)
              fwdHoldTimerRef.current = window.setTimeout(() => {
                fwdHeldRef.current = true
                startBoost()
              }, 350)
            }}
            onPointerUp={() => {
              if (fwdHoldTimerRef.current) window.clearTimeout(fwdHoldTimerRef.current)
              endBoost()
            }}
            onPointerLeave={() => {
              if (fwdHoldTimerRef.current) window.clearTimeout(fwdHoldTimerRef.current)
              fwdHeldRef.current = false
              endBoost()
            }}
            onPointerCancel={() => {
              if (fwdHoldTimerRef.current) window.clearTimeout(fwdHoldTimerRef.current)
              fwdHeldRef.current = false
              endBoost()
            }}
            title="快进 10 秒 (→) · 按住 3× 快进"
          >{I.fwd10}</button>
        </div>
      )}
      {boost && <div className="gx-speed-pill">3.0x 倍速快进中 »</div>}
      {status === 'ready' && (
        <div className={`ui-controls ${!showControls && !paused ? 'ui-hidden' : ''}`}>
          <div className="ui-progress-row">
            <div className="ui-track">
              {cacheSegs.length > 0 ? (
                cacheSegs.map((seg, i) => (
                  <div
                    key={`${i}-${Math.round(seg.l)}`}
                    className="ui-track-buf"
                    style={{ left: `${seg.l}%`, width: `${seg.w}%` }}
                  />
                ))
              ) : (
                <div
                  className="ui-track-buf"
                  style={{ width: `${Math.max(bufPct, seekDragging ? seekPreview : dur > 0 ? Math.min(1000, Math.round((cur / dur) * 1000)) : 0) / 10}%` }}
                />
              )}
              <div
                className="ui-track-fill"
                style={{ width: `${(seekDragging ? seekPreview : dur > 0 ? Math.min(1000, Math.round((cur / dur) * 1000)) : 0) / 10}%` }}
              />
            </div>
            {seekDragging && dur > 0 && (
              <div className="ui-seek-bubble" style={{ left: `${seekPreview / 10}%` }}>
                {fmt((seekPreview / 1000) * dur)}
              </div>
            )}
            <input
              type="range"
              min={0}
              max={1000}
              value={seekDragging ? seekPreview : dur > 0 ? Math.min(1000, Math.round((cur / dur) * 1000)) : 0}
              onPointerDown={(e) => { setSeekDragging(true); setSeekPreview(Number((e.target as HTMLInputElement).value)) }}
              onInput={(e) => { setSeekDragging(true); setSeekPreview(Number((e.target as HTMLInputElement).value)) }}
              onPointerUp={(e) => { setSeekDragging(false); commitSeek((Number((e.target as HTMLInputElement).value) / 1000) * dur) }}
              onPointerCancel={() => setSeekDragging(false)}
              onKeyUp={() => { setSeekDragging(false); commitSeek((seekPreview / 1000) * dur) }}
              className="ui-progress"
              aria-label="进度"
            />
          </div>

          <div className="ui-buttons">
            <button onClick={(e) => { e.stopPropagation(); togglePlay() }} title={paused ? '播放 (Space)' : '暂停 (Space)'}>
              {paused ? I.play : I.pause}
            </button>
            <button
              className="ui-ep-btn"
              disabled={!hasPrevEp}
              onClick={(e) => { e.stopPropagation(); goPrevEp() }}
              title={hasPrevEp ? '上一集' : '没有上一集'}
            >
              {I.prevEp}
            </button>
            <button
              className="ui-ep-btn"
              disabled={!hasNextEp}
              onClick={(e) => { e.stopPropagation(); goNextEp() }}
              title={hasNextEp ? '下一集' : '没有下一集'}
            >
              {I.nextEp}
            </button>
            <span className="ui-time">{fmt(cur)} / {fmt(dur)}</span>
            <div className="ui-flex" />

            {/* 选集卡片(仅剧集且大于 1 集时显示) */}
            {seasonEpisodes.length > 1 && (
              <div className="ui-menu-box">
                <button
                  onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'ep' ? null : 'ep') }}
                  title="选集"
                  className={`ui-ep-picker-btn ${openMenu === 'ep' ? 'ui-on' : ''}`}
                >
                  {I.episodes}
                  <span className="ui-ep-picker-label">选集</span>
                </button>
                {openMenu === 'ep' && (
                  <div className="ui-menu ui-ep-card" onClick={(e) => e.stopPropagation()}>
                    <div className="ui-sub-head">
                      <span>
                        {item?.ParentIndexNumber != null ? `第 ${item.ParentIndexNumber} 季` : '剧集列表'}
                        <small className="ui-ep-total"> · 共 {seasonEpisodes.length} 集</small>
                      </span>
                    </div>
                    <div className="ui-ep-list">
                      {seasonEpisodes.map((ep, idx) => {
                        const isCur = ep.Id === itemId
                        const no = ep.IndexNumber ?? idx + 1
                        const played = Boolean(ep.UserData?.Played)
                        return (
                          <button
                            key={ep.Id}
                            type="button"
                            className={`ui-ep-item ${isCur ? 'ui-on' : ''} ${played && !isCur ? 'is-played' : ''}`}
                            onClick={() => {
                              setOpenMenu(null)
                              if (!isCur) navigateToEpisode(ep.Id)
                            }}
                            title={`第${no}集 ${ep.Name}`}
                          >
                            <span className="ui-ep-no">{String(no).padStart(2, '0')}</span>
                            <span className="ui-ep-name">{ep.Name}</span>
                            {isCur && <span className="ui-ep-playing">播放中</span>}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 字幕设置卡片 */}
            <div className="ui-menu-box">
              <button
                onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'sub' ? null : 'sub') }}
                title="字幕"
                className={subOn ? 'ui-on' : 'ui-off'}
              >
                {I.sub}
              </button>
              {openMenu === 'sub' && (
                <div className="ui-menu ui-sub-card" onClick={(e) => e.stopPropagation()}>
                  <div className="ui-sub-head">
                    <span>字幕设置</span>
                    <button
                      type="button"
                      className={`ui-sub-toggle ${subOn ? 'is-on' : ''}`}
                      onClick={() => {
                        if (subOn) closeSub()
                        else if (subMenuTracks.length > 0) pickSubTrack(selectedSubEmby ?? subMenuTracks[0].embyIndex)
                        else { if (!CAN_STREAM_RENDER) playerRef.current?.setSubtitleEnable(true); setSubOn(true) }
                      }}
                    >
                      {subOn ? '已开启' : '已关闭'}
                    </button>
                  </div>

                  {subMenuTracks.length > 0 && (
                    <div className="ui-sub-tracks">
                      {subMenuTracks.map((t) => (
                        <button
                          key={t.embyIndex}
                          className={`ui-menu-item ${subOn && selectedSubEmby === t.embyIndex ? 'ui-on' : ''}`}
                          onClick={() => pickSubTrack(t.embyIndex)}
                        >
                          <span>{t.label}</span>
                          {subOn && selectedSubEmby === t.embyIndex && <span className="ui-check">✓</span>}
                        </button>
                      ))}
                    </div>
                  )}

                  {!pgsActive && (
                    <>
                      <div className="ui-sub-label">显示模式</div>
                      <div className="ui-seg">
                        <button
                          type="button"
                          className={!stripBilingual ? 'ui-on' : ''}
                          onClick={() => { void reloadSubPrefs(false, subSize) }}
                        >
                          双语 · 日+中
                        </button>
                        <button
                          type="button"
                          className={stripBilingual ? 'ui-on' : ''}
                          onClick={() => { void reloadSubPrefs(true, subSize) }}
                        >
                          仅中文
                        </button>
                      </div>
                    </>
                  )}
                  {pgsActive && (
                    <div className="ui-sub-label" style={{ opacity: 0.72 }}>
                      位图字幕 · 支持下方字号缩放
                    </div>
                  )}

                  <div className="ui-sub-label">字号大小</div>
                  <div className="ui-seg">
                    {([['sm', '小'], ['md', '中'], ['lg', '大']] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        className={subSize === key ? 'ui-on' : ''}
                        onClick={() => { void reloadSubPrefs(stripBilingual, key) }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {audioTracks.length > 1 && (
              <div className="ui-menu-box">
                <button
                  onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'audio' ? null : 'audio') }}
                  title="音轨"
                  className={openMenu === 'audio' ? 'ui-on' : ''}
                >
                  {I.audio}
                </button>
                {openMenu === 'audio' && (
                  <div className="ui-menu" onClick={(e) => e.stopPropagation()}>
                    {audioTracks.map((a) => (
                      <button
                        key={a.id}
                        className={`ui-menu-item ${selectedAudioId === a.id ? 'ui-on' : ''}`}
                        onClick={() => { void selectAudio(a.id); setOpenMenu(null) }}
                      >
                        <span>{a.label}</span>
                        {selectedAudioId === a.id && <span className="ui-check">✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="ui-menu-box">
              <button
                onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'speed' ? null : 'speed') }}
                title="倍速"
                className={`ui-speed-btn ${rate !== 1 ? 'ui-on' : ''}`}
              >
                {I.speed}
                {rate !== 1 && <span className="ui-speed-tag">{rate}×</span>}
              </button>
              {openMenu === 'speed' && (
                <div className="ui-menu" onClick={(e) => e.stopPropagation()}>
                  {[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map((r) => (
                    <button
                      key={r}
                      className={`ui-menu-item ${rate === r ? 'ui-on' : ''}`}
                      onClick={() => { changeRate(r); setOpenMenu(null) }}
                    >
                      <span>{r}×</span>
                      {rate === r && <span className="ui-check">✓</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 常驻音量控制 */}
            <button className="ui-mute" onClick={(e) => { e.stopPropagation(); toggleMute() }} title="静音">
              {muted || volume === 0 ? I.volOff : I.vol}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={muted ? 0 : Math.round(volume * 100)}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => changeVolume(Number(e.target.value) / 100)}
              className="ui-volume"
              aria-label="音量"
            />

            <div className="ui-menu-box">
              <button
                onClick={(e) => { e.stopPropagation(); setOpenMenu(openMenu === 'more' ? null : 'more') }}
                title="更多"
              >
                {I.more}
              </button>
              {openMenu === 'more' && (
                <div className="ui-menu" onClick={(e) => e.stopPropagation()}>
                  <button className="ui-menu-item" onClick={() => { setDiagOpen((v) => !v); setOpenMenu(null) }}>
                    {diagOpen ? '隐藏统计' : '显示统计'}
                  </button>
                </div>
              )}
            </div>

            <button onClick={(e) => { e.stopPropagation(); toggleFullscreen() }} title="全屏">
              {I.fs}
            </button>
          </div>
        </div>
      )}
      {status === 'ready' && startedRef.current && !gotFirstFrame && !paused && (
        <div className="ui-warmup">软解启动中,首次出画面可能需要几秒…</div>
      )}
      {audioDead && status === 'ready' && !paused && (
        <button
          className="ui-audiohint"
          onClick={(e) => {
            e.stopPropagation()
            recoverAudioCtx()
            smartPlay()
            setAudioDead(false)
          }}
        >
          🔇 点击开启声音并继续播放
        </button>
      )}
      {seekFlash && (
        <div
          className="ui-seek-flash"
          style={{ left: seekFlash.side === 'l' ? '25%' : '75%' }}
        >
          {seekFlash.side === 'l' ? '⏪ 快退 10 秒' : '快进 10 秒 ⏩'}
        </div>
      )}
      {diagOpen && (
        <div className="ui-diag" onClick={(e) => e.stopPropagation()}>
          <div className="ui-diag-head">
            <span>⚡ 播放链路</span>
            <button onClick={() => setDiagOpen(false)}>✕</button>
          </div>
          <div className="ui-diag-ok">✓ 链路正常</div>
          {diag && (
            <>
              <div className="ui-diag-sec">源</div>
              <div className="ui-diag-v strong">{diag.container} 容器</div>
              <div className="ui-diag-v dim">视频 {diag.vCount} · 音频 {diag.aCount} · 字幕 {diag.sCount}</div>
              <div className="ui-diag-sec">码率(片源)</div>
              <div className="ui-diag-v strong">{diag.mbps} Mbps</div>
              <div className="ui-diag-v dim">下折线为实时吞吐(缓冲满时趋近 0 属正常)</div>
              <svg className="ui-diag-spark" viewBox="0 0 120 24" preserveAspectRatio="none">
                <polyline
                  fill="none"
                  stroke="#ff6b9d"
                  strokeWidth="1.5"
                  points={(() => {
                    const h = bitrateHistRef.current.slice(-40)
                    if (h.length < 2) return '0,24 120,24'
                    const max = Math.max(...h, 0.1)
                    return h.map((v, i) => `${(i / (h.length - 1)) * 120},${24 - (v / max) * 22}`).join(' ')
                  })()}
                />
              </svg>
              <div className="ui-diag-sec">解码</div>
              <div className="ui-diag-v strong">{diag.vCodec} · {diag.decodeLabel}{diag.pipeline === 'WASM' ? ` · ${diag.fps.toFixed(2)}fps` : ''}</div>
              <div className="ui-diag-v dim">{diag.width}×{diag.height}{diag.height >= 2160 ? ' 4K' : diag.height >= 1080 ? ' 1080P' : diag.height > 0 ? ` ${diag.height}P` : ''}</div>
              <div className="ui-diag-v dim">
                {diag.aCodec === '无声' ? '音频 无声(严格零转码模式下无可本地解码音轨)' : `音频 ${diag.aCodec}${diag.aCh ? ` ${diag.aCh}ch` : ''} · WASM 软解`}
              </div>
              <div className="ui-diag-sec">渲染</div>
              <div className="ui-diag-v">{diag.pipeline === 'MSE' ? '播放器 MSE 画面' : '播放器自渲染画面'}</div>
              <div className="ui-diag-sec">显示</div>
              <div className="ui-diag-v">SDR 呈现</div>
            </>
          )}
        </div>
      )}
      {status === 'loading' && <div className="ui-loading">{stage}</div>}
      {status === 'error' && (
        <div className="ui-error">
          <p>{errText || '播放失败'}</p>
          {silentOffer && (
            <button
              onClick={() => {
                setStatus('loading')
                setErrText('')
                setSilentOffer(false)
                silentStarterRef.current?.()
              }}
            >
              无声播放
            </button>
          )}
          <button
            onClick={() => {
              setStatus('loading')
              setErrText('')
              setSilentOffer(false)
              if (src) setSrc({ ...src })
              else setResolveNonce((n) => n + 1)
            }}
          >
            重试
          </button>
          <button onClick={goToDetail}>返回</button>
        </div>
      )}
    </div>
  )
}