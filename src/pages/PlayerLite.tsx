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
import { loadPlaySession } from '../player/session'
import type { BaseItem, MediaSource, MediaStream } from '../api/types'
import {
  buildDeviceProfile,
  isAudioLocallyDecodable,
  pickPreferredAudioIndex,
} from '../player/deviceProfile'
import { stripApiKeyFromUrl, type EmbyApi } from '../api/emby'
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
import { destroyPlayerAndRelease } from '../player/avplayerCleanup'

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

/** 将 Emby 返回的相对或绝对流地址剥离 token 并解析为可请求的绝对 URL(兼容 viaMirror 与同源模式) */
function resolveEmbyStreamUrl(api: EmbyApi, rawUrl: string): string {
  const cleaned = stripApiKeyFromUrl(rawUrl.trim())
  if (!cleaned) return ''
  if (/^https?:\/\//i.test(cleaned)) return cleaned
  const path = cleaned.startsWith('/') ? cleaned : `/${cleaned}`
  try {
    // api.url 基于当前 api 的 server(含备用线路/同源模式)拼接,避免落到 localhost:5173
    return api.url(path)
  } catch {
    return new URL(path, location.href).toString()
  }
}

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

/** 各声道数的标准布局掩码(ffmpeg av_channel_layout_default 同款) */
const CHANNEL_DEFAULT_MASK: Record<number, bigint> = {
  1: 0x4n, 2: 0x3n, 3: 0xBn, 4: 0x107n, 5: 0x37n, 6: 0x3Fn, 7: 0x70Fn, 8: 0x63Fn,
}

interface SrcInfo {
  url: string
  kind: 'direct' | 'direct-stream' | 'transcode'
  ext?: string
  audioTranscoded?: boolean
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
  const hintRef = useRef<number | undefined>(undefined)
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
    void p.play().catch(() => {})
    // MediaStream 兜底模式:同步启动承载视频流的 <video>(等 srcObject 挂上轨道后再 play)
    const sv = streamVideoRef.current
    if (sv && sv.srcObject && sv.paused) void sv.play().catch(() => {})
    window.setTimeout(() => {
      try {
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
  // 上一集 / 下一集(按当前 Series + Season 列表计算相邻集)
  const [epNav, setEpNav] = useState<{ prev?: string; next?: string }>({})
  useEffect(() => {
    let cancelled = false
    setEpNav({})
    const curItem = item
    if (!curItem || curItem.Type !== 'Episode' || !curItem.SeriesId || !curItem.SeasonId) return
    ;(async () => {
      try {
        const eps = await api.episodes(curItem.SeriesId!, curItem.SeasonId!)
        if (cancelled) return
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
  const goPrevEp = useCallback(() => { if (epNav.prev) navigate(`/play/${epNav.prev}`) }, [epNav.prev, navigate])
  const goNextEp = useCallback(() => { if (epNav.next) navigate(`/play/${epNav.next}`) }, [epNav.next, navigate])
  const [src, setSrc] = useState<SrcInfo | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [errText, setErrText] = useState('')
  // 无 WebGL 兜底:MediaStream 容器渲染(MediaStreamTrackGenerator → <video srcObject>)
  const mediaStreamRef = useRef<InstanceType<typeof globalThis.MediaStream> | null>(null)
  const streamVideoRef = useRef<HTMLVideoElement | null>(null)
  const streamAttachCleanupRef = useRef<(() => void) | null>(null)
  const subOverlayRef = useRef<HTMLDivElement | null>(null)
  const fallbackSubCuesRef = useRef<FixedAssCue[]>([])
  const [stage, setStage] = useState(() => (viaMirror ? '正在建立播放链路(备用线路)…' : '正在建立播放链路…'))
  const [badge, setBadge] = useState('')
  // 控制栏状态
  const [paused, setPaused] = useState(false)
  const [cur, setCur] = useState(0)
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
  // 字幕轨选择(UHD 式):全部文本轨列出由用户挑选
  const [subMenuTracks, setSubMenuTracks] = useState<Array<{ embyIndex: number; label: string }>>([])
  const [selectedSubEmby, setSelectedSubEmby] = useState<number | null>(null)
  const preferredSubEmbyRef = useRef(0)
  // 通道升级计数:变更触发 init effect 完整重新 resolve
  const [resolveNonce, setResolveNonce] = useState(0)
  const extSubStreamIdOfRef = useRef<Map<number, number>>(new Map())
  const [showControls, setShowControls] = useState(true)
  const [openMenu, setOpenMenu] = useState<'audio' | 'speed' | 'sub' | 'more' | null>(null)
  const [audioTracks, setAudioTracks] = useState<Array<{ id: number; label: string }>>([])
  const [selectedAudioId, setSelectedAudioId] = useState(-1)
  // 播放链路统计(打开后长久保活,seek/拖动不影响)
  const [diagOpen, setDiagOpen] = useState(false)
  // 实时视频流吞吐(右上角状态区,不依赖统计面板是否打开)
  const [liveRateText, setLiveRateText] = useState('↓ 0 KB/s')
  // 缓存/下载进度百分比(0-1000),用于进度条上的浅色缓存条(内置拉流回退路径)
  const [bufPct, setBufPct] = useState(0)
  // 内存缓存 loader 的缓存区间(千分比),可同时显示多段缓存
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
  const seekLockRef = useRef<{ target: number; until: number } | null>(null)
  const bitrateHistRef = useRef<number[]>([])
  const rxPrevRef = useRef<{ bytes: number; t: number } | null>(null)
  const liveRxRef = useRef<{ bytes: number; t: number; loader?: MemoryCacheIOLoader | null } | null>(null)
  const cacheLoaderRef = useRef<MemoryCacheIOLoader | null>(null)
  const bufBaseBytesRef = useRef(0)
  const bufBaseSecRef = useRef(0)
  const hideTimerRef = useRef<number | null>(null)
  const shellRef = useRef<HTMLDivElement | null>(null)
  const reloadingRef = useRef(false)
  const lastSeekDoneRef = useRef(0)
  const hardReloadRef = useRef<(atSec: number) => Promise<void>>(async () => {})

  const profile = useMemo(() => buildDeviceProfile(false), [])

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

  // ---------- 字幕准备:Emby 文本字幕 → 官方 externalSubtitles ----------
  const prepareExternalSubs = useCallback(async (): Promise<Array<{ source: File; lang?: string; title?: string; embyIndex: number }>> => {
    const ms = msRef.current
    if (!ms) return []
    const GRAPHIC = ['pgs', 'pgssub', 'dvdsub', 'sup', 'dvbsub']
    const allSubs = (ms.MediaStreams ?? []).filter((x) => x.Type === 'Subtitle')
    const picked = sessionSubIndex != null ? allSubs.find((x) => x.Index === sessionSubIndex) : undefined
    const pickedGraphic = Boolean(picked && GRAPHIC.includes((picked.Codec ?? '').toLowerCase()))
    const text = allSubs.filter((x) => !GRAPHIC.includes((x.Codec ?? '').toLowerCase()))
    if (text.length === 0) return []
    rawSubsRef.current = []
    fallbackSubCuesRef.current = []
    const vStream = (ms.MediaStreams ?? []).find((x) => x.Type === 'Video')
    const resX = vStream?.Width || 1920
    const resY = vStream?.Height || 1080
    const initStrip = getBilingualStripPref()
    const initSize = getSubtitleSizePref()
    const results = await Promise.all(
      text.map(async (pick): Promise<{ source: File; lang: string; title: string; embyIndex: number } | null> => {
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
          console.info(`[subtitle] 提取(固定格式 ${resX}x${resY}):轨 ${pick.Index} ${pick.Codec} ${Math.round(content.length / 1024)}KB`)
          return { source: file, lang, title, embyIndex: pick.Index }
        } catch (e) {
          console.warn('[subtitle] 轨道提取失败,跳过', pick.Index, e)
          return null
        }
      }),
    )
    const out = results.filter((x): x is NonNullable<typeof x> => x !== null)
    setSubMenuTracks(out.map((o) => ({ embyIndex: o.embyIndex, label: o.title })))
    let best: MediaStream | undefined
    if (picked && !pickedGraphic) best = text.find((t) => t.Index === picked.Index)
    if (!best && !pickedGraphic && !picked) {
      best =
        (ms.DefaultSubtitleStreamIndex != null
          ? text.find((t) => t.Index === ms.DefaultSubtitleStreamIndex)
          : undefined) ??
        text.find((t) => t.IsDefault) ??
        text.find((t) => (t.Language ?? '').toLowerCase().startsWith('zh')) ??
        text[0]
    }
    if (!best && !pickedGraphic) best = text[0]
    preferredSubEmbyRef.current = best ? best.Index : -1
    if (best) out.sort((a, b) => (a.embyIndex === best!.Index ? -1 : b.embyIndex === best!.Index ? 1 : 0))
    return out
  }, [api, itemId, sessionSubIndex])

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

  // 装载全部外挂字幕并捕获各自的内核流 id(逐个 diff),随后选中优先轨
  const attachSubtitles = useCallback(async () => {
    const player = playerRef.current
    const subs = extSubsLoadedRef.current
    if (!player || subs.length === 0) return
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
    const syncPreferred = async () => {
      if (playerRef.current !== player) return
      const wanted = preferredSubEmbyRef.current
      // 读最新映射:热切换双语/字号后会更新 extSubStreamIdOfRef,避免旧 idOf 覆盖新流
      const pid = extSubStreamIdOfRef.current.get(wanted)
      if (!pid) return
      // 播放器尚未进入 LOADED/PLAYING 等就绪态时跳过本次选轨，减少字幕渲染器未创建时的噪音
      const st = player.getStatus?.()
      if (!startedRef.current && (st === undefined || st < 4)) return
      try {
        setSelectedSubEmby(wanted)
        // selectSubtitle 在尚无已选字幕流时会静默失败;这里按当前内核选中 id 补一次
        if (Number(player.getSelectedSubtitleStreamId?.() ?? -1) !== pid) {
          await player.selectSubtitle(pid).catch(() => {})
        }
      } catch { /* ignore */ }
    }
    await syncPreferred()
    // 起播时 avplayer 会按内置默认字幕重建字幕渲染器,可能覆盖刚选的外挂轨(表现为字幕乱码/串轨);
    // 起播后短时间内多次把用户选择的轨对齐回来
    ;[200, 600, 1200, 2000, 3500].forEach((d) => {
      window.setTimeout(() => { void syncPreferred() }, d)
    })
    console.info(`[subtitle] 外挂字幕已装载:${subs.length} 条,可选 ${idOf.size} 条`)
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
          codecparProxy?: { codecType?: unknown; chLayout?: { order: unknown; nbChannels: number; u: { mask: bigint } } }
        }>
        const cpOf = (id?: number) => proxies.find((x) => x.id === id)?.codecparProxy
        const pool = streams.filter((s) => {
          // MP4 的封面图(MJPEG attached picture)也是 video 流:必须排除,
          // 否则会被选成主视频去加载 mjpeg 解码器(还会导致无此 wasm 时整条链路失败)。
          if (Number(s.attachedPic ?? 0) !== 0 || (Number(s.disposition ?? 0) & 1024) !== 0) return false
          const cp = cpOf(s.id)
          return cp ? Number(cp.codecType) === mediaType : false
        })
        if (mediaType === 1) {
          const hintCh = (msRef.current?.MediaStreams ?? []).find((x) => x.Type === 'Audio')?.Channels ?? 0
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
          if (hintRef.current !== undefined) {
            const hinted = pool.find((s) => s.index === hintRef.current)
            if (hinted) return hinted
          }
        }
        return pool[0]
      }) as never,
      enableWorker: globalThis.crossOriginIsolated === true,
      enableWebGPU: false,
      enableHardware: true,
      enableWebCodecs: true,
      // 120 秒(2 分钟)预读:历史/已下载段由主线程内存缓存保留;
      // 预读队列完整驻留 WASM 内存,2 分钟约比 60 秒多占 100MB+,但低于 180 秒的 1GB 峰值
      preLoadTime: 120,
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
              lastSeekDoneRef.current = Date.now()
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
          window.setTimeout(() => {
            const p = playerRef.current
            if (!p || reloadingRef.current) return
            if (seekLockRef.current || Date.now() - lastSeekDoneRef.current < 2500) return
            const nowSec = Number(p.currentTime ?? 0) / 1000
            if (Math.abs(nowSec - target) > 3) {
              console.warn(`[resume] 续播未生效(${nowSec.toFixed(1)}s ≠ ${target.toFixed(1)}s),重新 seek`)
              lastSeekDoneRef.current = Date.now()
              void p.seek(BigInt(Math.round(target * 1000))).catch(() => {})
            }
          }, 2500)
        }
        try {
          await player.seek(BigInt(Math.round(target * 1000)))
          lastSeekDoneRef.current = Date.now()
          seekLockRef.current = { target, until: Date.now() + 6000 }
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
            lastSeekDoneRef.current = Date.now()
            seekLockRef.current = { target, until: Date.now() + 6000 }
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
        const lock = seekLockRef.current
        if (lock) {
          if (Math.abs(nowSec - lock.target) <= 2.5 || nowMs > lock.until) seekLockRef.current = null
          else {
            setCur(lock.target)
            return
          }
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
        if (!pausedRef.current && nowMs - lastSeekDoneRef.current < 6000) {
          let vDead = false
          try {
            const st2 = player.getStats?.()
            vDead = Number(st2?.videoRenderFramerate ?? 0) === 0
          } catch { /* ignore */ }
          vDeadCountRef.current = vDead ? vDeadCountRef.current + 1 : 0
          if (vDeadCountRef.current >= 4) {
            vDeadCountRef.current = 0
            console.warn('[player] seek 后视频无渲染,软重载恢复')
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
          if (next) navigate(`/play/${next.Id}`)
          else navigate(-1)
        } catch { navigate(-1) }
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
  }, [api, itemId, navigate, smartPlay])

  // ---------- 初始化:媒体信息 + 播放决策 ----------
  useEffect(() => {
    let cancelled = false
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
        const info = await api.playbackInfo(itemId, profile, 0, false, sessionMsId || undefined)
        if (cancelled) return
        playSessionRef.current = info.PlaySessionId
        const ms: MediaSource | undefined =
          (info.MediaSources ?? []).find((m) => m.Id === sessionMsId) ?? info.MediaSources?.[0]
        if (!ms) {
          setStatus('error')
          setErrText('服务器没有返回可用的媒体源')
          return
        }
        msRef.current = ms
        extSubsPRef.current = prepareExternalSubs().catch(() => [])
        const container = (ms.Container ?? 'mp4').split(',')[0]
        const canDirect = ms.SupportsDirectPlay || ms.SupportsDirectStream
        const as: MediaStream | undefined = (ms.MediaStreams ?? []).find((x) => x.Type === 'Audio')

        const audioStreams = (ms.MediaStreams ?? []).filter((x) => x.Type === 'Audio')
        hintRef.current = pickPreferredAudioIndex(
          audioStreams.map((x) => ({ index: x.Index, codec: x.Codec, channels: x.Channels, isDefault: x.IsDefault })),
          false,
        )

        const audioLocal = isAudioLocallyDecodable(as?.Codec, false)
        const remuxUrl = (ms.DirectStreamUrl ?? ms.TranscodingUrl ?? '').trim()
        if (canDirect && !audioLocal && remuxUrl) {
          const url = resolveEmbyStreamUrl(api, remuxUrl)
          if (url) {
            const ext = (url.match(/\.(mkv|ts|m3u8|mp4)(?:$|\?)/i)?.[1] ?? 'mkv').toLowerCase()
            setBadge(sessionRouteName || '直连视频 · 音频转码')
            setSrc({ url, kind: 'direct-stream', ext, audioTranscoded: true })
            return
          }
        }

        if (canDirect) {
          const pos = (it.UserData?.PlaybackPositionTicks ?? 0) / 10_000_000
          resumeSecRef.current = pos > 10 ? pos - 0.75 : 0
          setBadge(sessionRouteName || '直连')
          setSrc({
            url: api.mediaUrl(`/emby/Videos/${itemId}/stream`, {
              Static: true,
              MediaSourceId: ms.Id,
              PlaySessionId: info.PlaySessionId ?? '',
            }),
            kind: 'direct',
            ext: container,
          })
        } else {
          const url = resolveEmbyStreamUrl(api, ms.TranscodingUrl ?? '')
          if (!url) {
            setStatus('error')
            setErrText('服务器未允许直连,也未提供转码链路')
            return
          }
          const ext = (url.match(/\.(mp4|mkv|ts|m3u8)(?:$|\?)/i)?.[1] ?? (ms.Container ?? 'ts')).toLowerCase()
          setBadge(sessionRouteName || '服务器转码')
          setSrc({ url, kind: 'transcode', ext })
        }
      } catch (e) {
        if (!cancelled) {
          setStatus('error')
          setErrText(e instanceof Error ? e.message : String(e))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api, itemId, navigate, profile, resolveNonce, sessionMsId, sessionRouteName, prepareExternalSubs])

  // ---------- MSE 兼容通道启动看门狗:无 WebGL 降级 MSE 后若一直无首帧,给出中性失败提示 ----------
  useEffect(() => {
    if (status !== 'ready' || gotFirstFrame || paused) return
    if (!(useMseRef.current || srcRef.current?.kind === 'transcode' || !HAS_REAL_WEBGL)) return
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
        // 兼容回退/换源时旧实例可能仍处于 PLAYING/LOADING 等状态,libmedia 要求先 stop 再 load
        try {
          if (Number(player.getStatus?.() ?? 0) !== 0) await player.stop(true)
        } catch { /* ignore */ }
        const v0 = (msRef.current?.MediaStreams ?? []).find((x) => x.Type === 'Video')
        const br = v0?.BitRate ?? 0
        const preload = Math.min(64 * 1024 * 1024, Math.max(8 * 1024 * 1024, Math.round((br / 8) * 20)))
        const headers = api.streamHeaders()
        // 直连静态文件走主线程内存缓存 Loader:seek 后已下载区间可复用,不再整段重下;
        // HLS 转码/分片流仍走 libmedia 内置拉流。
        const prevLoader = cacheLoaderRef.current
        if (prevLoader) {
          cacheLoaderRef.current = null
          void prevLoader.stop().catch(() => {})
        }
        let loadSource: string | MemoryCacheIOLoader = src.url
        if (src.kind === 'direct') {
          try {
            const loader = new MemoryCacheIOLoader({
              url: src.url,
              headers,
              ext: src.ext || (msRef.current?.Container ?? 'mp4').split(',')[0] || 'mp4',
              prefetchBytes: Math.min(32 * 1024 * 1024, preload),
              maxCacheBytes: pickMemoryCacheBudget(),
              retryCount: 10,
              retryInterval: 500,
            })
            cacheLoaderRef.current = loader
            loadSource = loader
            liveRxRef.current = null
            setCacheSegs([])
          } catch (e) {
            console.warn('[cache-io] 初始化失败,回退内置拉流', e)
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
        setStatus('ready')
        try {
          const streams = (playerRef.current?.getStreams?.() ?? []) as unknown as Array<{
            id: number
            mediaType: string
            codecparProxy?: { channels?: unknown }
          }>
          const auds = streams.filter((x) => String(x.mediaType ?? '').toLowerCase() === 'audio')
          setAudioTracks(auds.map((a, i) => ({
            id: a.id,
            label: `音轨 ${i + 1}${a.codecparProxy?.channels ? ` ${String(a.codecparProxy.channels)}ch` : ''}`,
          })))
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
  }, [src, attachSubtitles, api])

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
      // 清掉调试用的全局引用,避免离开播放页后旧的 AVPlayer/WASM 对象被挂在 window 上无法释放
      try {
        const w = window as unknown as Record<string, unknown>
        if (w.__litePlayer === player) w.__litePlayer = null
      } catch { /* ignore */ }
    }
  }, [api, itemId])

  // DOM 字体注册:libmedia 字幕是 DOM 渲染,靠 CSS 字体匹配
  useEffect(() => {
    if (status !== 'ready') return
    void registerFontFaces()
  }, [status])

  // ---------- 字幕容器对齐实际视频画面矩形(解决非全屏上下黑边时字幕乱跳) ----------
  const syncOverlayRect = useCallback(() => {
    const surface = surfaceRef.current
    if (!surface) return
    const rect = surface.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return

    const v = msRef.current?.MediaStreams?.find((x) => x.Type === 'Video')
    const vw = v?.Width || 16
    const vh = v?.Height || 9
    const containerRatio = rect.width / rect.height
    const videoRatio = vw / vh

    let w = rect.width
    let h = rect.height
    let left = 0
    let top = 0
    if (containerRatio > videoRatio) {
      w = rect.height * videoRatio
      left = (rect.width - w) / 2
    } else {
      h = rect.width / videoRatio
      top = (rect.height - h) / 2
    }

    const assBox = surface.querySelector('.ASS-box') as HTMLElement | null
    if (assBox) {
      assBox.style.position = 'absolute'
      assBox.style.left = `${left}px`
      assBox.style.top = `${top}px`
      assBox.style.width = `${w}px`
      assBox.style.height = `${h}px`
      assBox.style.right = 'auto'
      assBox.style.bottom = 'auto'
      assBox.style.pointerEvents = 'none'
    }
  }, [])

  useEffect(() => {
    if (status !== 'ready') return
    syncOverlayRect()
    window.addEventListener('resize', syncOverlayRect)
    document.addEventListener('fullscreenchange', syncOverlayRect)
    const mo = new MutationObserver(() => syncOverlayRect())
    if (surfaceRef.current) {
      mo.observe(surfaceRef.current, { childList: true, subtree: true })
    }
    return () => {
      window.removeEventListener('resize', syncOverlayRect)
      document.removeEventListener('fullscreenchange', syncOverlayRect)
      mo.disconnect()
    }
  }, [status, gotFirstFrame, forceLandscape, syncOverlayRect])

  // ---------- 位图字幕(PGS/DVDSUB 等)原生渲染 ----------
  useEffect(() => {
    if (status !== 'ready') return
    const t = setTimeout(async () => {
      const player = playerRef.current
      const ms = msRef.current
      if (!player || !ms) return
      const GRAPHIC = ['pgs', 'pgssub', 'dvdsub', 'sup', 'dvbsub']
      const all = (ms.MediaStreams ?? []).filter((x) => x.Type === 'Subtitle')
      const textSubs = all.filter((x) => !GRAPHIC.includes((x.Codec ?? '').toLowerCase()))
      const picked = sessionSubIndex != null ? all.find((x) => x.Index === sessionSubIndex) : undefined
      let targetSub: MediaStream | undefined
      if (picked && GRAPHIC.includes((picked.Codec ?? '').toLowerCase())) {
        targetSub = picked
      } else if (!picked && textSubs.length === 0) {
        targetSub = all.find((x) => (x.Language ?? '').toLowerCase().startsWith('zh')) ?? all[0]
      }
      if (!targetSub) return
      try {
        const streams = (player.getStreams?.() ?? []) as unknown as Array<{ id: number; index?: number }>
        const target = streams.find((s) => Number(s.index) === targetSub.Index)
        if (target) {
          await player.selectSubtitle(target.id).catch(() => {})
          player.setSubtitleEnable(true)
          setSelectedSubEmby(targetSub.Index)
          setSubOn(true)
          console.info(`[subtitle] 位图字幕轨已选:轨 ${targetSub.Index}`)
        }
      } catch { /* ignore */ }
    }, 800)
    return () => clearTimeout(t)
  }, [status, itemId, sessionSubIndex])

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
    setStage('正在恢复播放…')
    try {
      WASM_VDEC_USED.clear()
      await player.load(srcRef.current.url, {
        ext: srcRef.current.ext,
        http: { headers: api.streamHeaders() },
      } as never)
      await attachSubtitles()
      if (atSec > 0) {
        void player.seek(BigInt(Math.round(atSec * 1000))).catch(() => {})
        window.setTimeout(() => {
          const p = playerRef.current
          if (!p || reloadingRef.current) return
          const nowSec = Number(p.currentTime ?? 0) / 1000
          if (Math.abs(nowSec - atSec) > 3) {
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
      const hasAudio = (msRef.current?.MediaStreams?.some((x) => x.Type === 'Audio')) ?? false
      if (hasAudio && !audioAliveRef.current && !pausedRef.current && now - readyAtRef.current > 300_000 && now - audio.lastAt > 60_000) {
        audio.lastAt = now
        console.warn('[player] 5 分钟无音频渲染,软重载恢复')
        void hardReload(sec)
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [status, src, hardReload])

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

  const seekCoalesceRef = useRef<{ at: number; timer?: number }>({ at: 0 })
  const commitSeek = useCallback((targetSec: number) => {
    const target = Math.max(0, Math.min(targetSec, dur || targetSec))
    seekLockRef.current = { target, until: Date.now() + 6000 }
    // 记录 seek 基线的已读字节数,缓存进度从新位置重新折算
    try {
      const st = playerRef.current?.getStats?.()
      bufBaseBytesRef.current = Number(st?.bufferReceiveBytes ?? 0)
      bufBaseSecRef.current = target
    } catch { /* ignore */ }
    setCur(target)
    const doSeek = () => {
      const player = playerRef.current
      if (!player) return
      if (reloadingRef.current || !dur) return
      try {
        lastSeekDoneRef.current = Date.now()
        void player.seek(BigInt(Math.round(target * 1000))).then(() => {
          // seek 完成后重新落基线,避免 seek 过程中旧位置已读字节算进新缓存段
          try {
            const st = playerRef.current?.getStats?.()
            bufBaseBytesRef.current = Number(st?.bufferReceiveBytes ?? 0)
            bufBaseSecRef.current = target
          } catch { /* ignore */ }
        }).catch(() => {})
      } catch { /* 忽略,用户可重试 */ }
    }
    const now = Date.now()
    if (now - seekCoalesceRef.current.at < 350) {
      seekCoalesceRef.current.at = now
      if (seekCoalesceRef.current.timer) window.clearTimeout(seekCoalesceRef.current.timer)
      seekCoalesceRef.current.timer = window.setTimeout(() => {
        seekCoalesceRef.current.at = Date.now()
        doSeek()
      }, 300)
      return
    }
    seekCoalesceRef.current.at = now
    doSeek()
  }, [dur])

  const seekBy = useCallback((delta: number) => {
    commitSeek(Math.max(0, Math.min(dur || 1e9, cur + delta)))
  }, [commitSeek, cur, dur])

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
          const rect = surfaceRef.current?.getBoundingClientRect()
          if (rect && rect.width > 0 && rect.height > 0) {
            playerRef.current?.resize(Math.round(rect.width), Math.round(rect.height))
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
      return
    }
    so.lock('landscape')
      .then(() => { setForceLandscape(false); kickResize() })
      .catch(() => {
        if (attempt >= 4) {
          setForceLandscape(true)
          return
        }
        const t = window.setTimeout(() => tryLockLandscape(attempt + 1), 250 * (attempt + 1))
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

  const toggleFullscreen = useCallback(() => {
    const el = shellRef.current as (HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }) | null
    try {
      if (document.fullscreenElement) {
        clearOrientRetry()
        setForceLandscape(false)
        kickResize()
        try { (screen.orientation as ScreenOrientation & { unlock?: () => void }).unlock?.() } catch { /* ignore */ }
        void document.exitFullscreen().catch(() => {})
        return
      }
      const req = el?.requestFullscreen?.bind(el) ?? el?.webkitRequestFullscreen?.bind(el)
      if (!req) {
        reportFatal('当前浏览器不支持网页全屏 API,请改用 Chrome')
        setForceLandscape(true)
        return
      }
      Promise.resolve(req()).then(() => {
        tryLockLandscape(0)
        kickResize()
      }).catch((e: unknown) => {
        reportFatal('进入全屏失败: ' + String((e as Error)?.message ?? e))
        setForceLandscape(true)
      })
    } catch (e) {
      reportFatal('全屏异常: ' + String((e as Error)?.message ?? e))
    }
  }, [tryLockLandscape, clearOrientRetry, kickResize])

  const selectAudio = useCallback(async (id: number) => {
    const player = playerRef.current
    if (!player) return
    try {
      await player.selectAudio(id)
      setSelectedAudioId(id)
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

  useEffect(() => {
    if (status !== 'ready') return
    const surface = surfaceRef.current
    if (!surface) return
    const detach = attachMobileGestures(surface, {
      onSingleTap: () => setShowControls((v) => {
        if (!v) armHide()
        else if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current)
        return !v
      }),
      onDoubleTap: (zone) => {
        setShowControls(true)
        armHide()
        if (zone === 'l') { commitSeek(Math.max(0, cur - 10)); flashSeek('l') }
        else if (zone === 'r') { commitSeek(Math.min(dur || 1e9, cur + 10)); flashSeek('r') }
        else togglePlay()
      },
      onLongPressStart: () => startBoost(),
      onLongPressEnd: () => endBoost(),
      onVolume: (f) => { playerRef.current?.setVolume(f); setVolume(f); setMuted(f === 0) },
      onBrightness: () => { /* 亮度遮罩由手势模块内部渲染 */ },
      onScrubPreview: (deltaSec) => setCur(Math.max(0, Math.min(dur || 1e9, cur + deltaSec))),
      onScrubCommit: (deltaSec) => commitSeek(Math.max(0, Math.min(dur || 1e9, cur + deltaSec))),
      getVolume: () => volume,
    })
    return detach
  }, [status, armHide, cur, dur, commitSeek, startBoost, endBoost, volume, togglePlay, flashSeek])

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
      itemRaw.sig = subPrefSig(nextStrip, nextSize)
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
      player.setSubtitleEnable(true)
      setSubOn(true)
      await player.selectSubtitle(newId).catch(() => {})
    }
    armHide()
  }, [armHide, swapTrackSub, applyFallbackSubTrack])

  const pickSubTrack = useCallback((embyIndex: number) => {
    const player = playerRef.current
    if (!player) return
    if (CAN_STREAM_RENDER) {
      preferredSubEmbyRef.current = embyIndex
      applyFallbackSubTrack(embyIndex)
      setSelectedSubEmby(embyIndex)
      setSubOn(true)
      setOpenMenu(null)
      armHide()
      return
    }
    const applyTrack = (sid: number | undefined) => {
      setSelectedSubEmby(embyIndex)
      setSubOn(true)
      preferredSubEmbyRef.current = embyIndex
      player.setSubtitleEnable(true)
      if (sid !== undefined) void player.selectSubtitle(sid).catch(() => {})
      setOpenMenu(null)
      armHide()
    }
    const itemRaw = rawSubsRef.current.find((x) => x.embyIndex === embyIndex)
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
  }, [armHide, swapTrackSub, applyFallbackSubTrack])

  const closeSub = useCallback(() => {
    if (!CAN_STREAM_RENDER) playerRef.current?.setSubtitleEnable(false)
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

  // 右上角实时下载速度 + 进度条缓存进度(独立于统计面板,始终每秒采样一次)
  useEffect(() => {
    if (status !== 'ready') {
      liveRxRef.current = null
      setLiveRateText('↓ 0 KB/s')
      setBufPct(0)
      setCacheSegs([])
      return
    }
    const collect = () => {
      const ui = playerRef.current
      const now = performance.now()
      const ms = msRef.current
      const d = durRef.current
      const size = Number(ms?.Size ?? 0)
      const streams = ms?.MediaStreams ?? []
      const bitrate = streams.reduce((acc, x) => acc + Number((x as { BitRate?: number }).BitRate ?? 0), 0)
      const bytesPerSec = size > 0 ? size / d : bitrate > 0 ? bitrate / 8 : 0

      // ---------- 内存缓存 Loader:真实网络速率 + 多段缓存区间 ----------
      const loader = cacheLoaderRef.current
      if (loader) {
        const netBytes = loader.getNetBytes()
        const prev = liveRxRef.current
        let bps = 0
        if (prev && prev.loader === loader && now > prev.t && netBytes >= prev.bytes) {
          bps = (netBytes - prev.bytes) / ((now - prev.t) / 1000)
        }
        liveRxRef.current = { bytes: netBytes, t: now, loader }
        setLiveRateText(formatRateText(bps))
        setBufPct(0)

        if (!(d > 0)) {
          setCacheSegs([])
          return
        }
        const totalBytes = size > 0 ? size : bytesPerSec > 0 ? bytesPerSec * d : 0
        const raw = loader.getCachedRanges()
        if (totalBytes > 0 && raw.length) {
          const segs: Array<{ l: number; w: number }> = []
          for (const r of raw) {
            const l = Math.max(0, Math.min(1000, Math.round((r.start / totalBytes) * 1000)))
            const e = Math.max(0, Math.min(1000, Math.round((r.end / totalBytes) * 1000)))
            if (e <= l) continue
            const last = segs[segs.length - 1]
            if (last && l <= last.l + last.w + 1) {
              last.w = Math.max(last.l + last.w, e) - last.l
            } else if (segs.length < 120) {
              segs.push({ l, w: e - l })
            }
          }
          setCacheSegs(segs)
        } else {
          setCacheSegs([])
        }
        return
      }

      // ---------- 回退路径(libmedia 内置 FetchIOLoader:HLS/转码等) ----------
      const st = ui?.getStats?.()
      const rx = Number(st?.bufferReceiveBytes ?? 0)
      const prev = liveRxRef.current
      let bps = 0
      if (prev && prev.loader == null && now > prev.t && rx >= prev.bytes) {
        bps = (rx - prev.bytes) / ((now - prev.t) / 1000)
      }
      liveRxRef.current = { bytes: rx, t: now, loader: null }
      setLiveRateText(formatRateText(bps))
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
    const t = window.setInterval(collect, 1000)
    return () => window.clearInterval(t)
  }, [status])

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
      const aEm = emby.find((x) => x.Type === 'Audio' && x.IsDefault) ?? emby.find((x) => x.Type === 'Audio')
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
        aCodec: (aEm?.Codec ?? '—').toUpperCase(),
        aCh: Number(aEm?.Channels ?? 0),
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
    const onFsChange = () => {
      if (!document.fullscreenElement) {
        clearOrientRetry()
        setForceLandscape(false)
      }
    }
    const onResize = () => {
      if (window.innerWidth > window.innerHeight) setForceLandscape(false)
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
          e.preventDefault()
          pausedRef.current ? void player.play().catch(() => {}) : player.pause()
          pausedRef.current = !pausedRef.current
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
          if (!document.fullscreenElement) navigate(-1)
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
  }, [navigate, commitSeek, startBoost, endBoost])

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
      let bottom: FixedAssCue | null = null
      const tops: FixedAssCue[] = []
      for (const c of fallbackSubCuesRef.current) {
        if (t >= c.start && t < c.end) {
          if (c.style === 'Sign') tops.push(c)
          else bottom = c
        }
      }
      const visible = subOn && (bottom !== null || tops.length > 0)
      overlay.style.visibility = visible ? 'visible' : 'hidden'
      if (!visible) {
        lastKey = ''
        return
      }
      const rect = overlay.getBoundingClientRect()
      const sv = streamVideoRef.current
      let contentH = rect.height
      let offsetY = 0
      if (sv && sv.videoWidth > 0 && sv.videoHeight > 0) {
        const scale = Math.min(rect.width / sv.videoWidth, rect.height / sv.videoHeight)
        contentH = sv.videoHeight * scale
        offsetY = (rect.height - contentH) / 2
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

  return (
    <div
      ref={shellRef}
      className={`ui-player-page ${forceLandscape ? 'ui-force-landscape' : ''} ${!showControls && status === 'ready' && !paused ? 'ui-hide-cursor' : ''}`}
      onMouseMove={() => setShowControls(true)}
    >
      {item && (
        <div className={`ui-top ${!showControls && status === 'ready' && !paused ? 'ui-hidden' : ''}`}>
          <button className="back-pill" onClick={() => navigate(-1)}>← 返回</button>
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
                    key={i}
                    className="ui-track-buf"
                    style={{ left: `${seg.l / 10}%`, width: `${seg.w / 10}%` }}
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
              <div className="ui-diag-v dim">音频 {diag.aCodec}{diag.aCh ? ` ${diag.aCh}ch` : ''} · WASM 软解</div>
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
          <button onClick={() => { setStatus('loading'); setErrText(''); if (src) setSrc({ ...src }) }}>重试</button>
          <button onClick={() => navigate(-1)}>返回</button>
        </div>
      )}
    </div>
  )
}