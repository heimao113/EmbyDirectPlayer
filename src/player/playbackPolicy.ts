/**
 * 播放策略与本地能力表(严格零转码模式)。
 *
 * 项目约束:
 * - 服务器只负责认证、媒体信息和原始文件 Range 响应;
 * - 禁止服务器视频/音频转码(包括 TrueHD、DTS-HD 的音频转码兜底);
 * - 严格模式禁止 Direct Stream / Remux(即使只是容器重封装);
 * - 所有解封装/解码都在浏览器本地完成,不支持的媒体明确提示。
 *
 * 能力状态分三级:
 * - verified   : 已用真实媒体样本完成本地播放验证
 * - provisional: libmedia 存在对应 WASM 解码器映射,但缺少真实样本/特定 profile 验证
 * - unsupported : 没有本地解码器映射,明确不支持
 */
export interface PlaybackPolicy {
  allowDirectPlay: boolean
  /** 严格模式必须为 false(容器重封装/服务器改写媒体流都不允许) */
  allowDirectStream: boolean
  allowVideoTranscode: boolean
  allowAudioTranscode: boolean
  allowSubtitleBurnIn: boolean
  allowLocalWasmDecode: boolean
}

export const STRICT_ZERO_TRANSCODE_POLICY: Readonly<PlaybackPolicy> = Object.freeze({
  allowDirectPlay: true,
  allowDirectStream: false,
  allowVideoTranscode: false,
  allowAudioTranscode: false,
  allowSubtitleBurnIn: false,
  allowLocalWasmDecode: true,
})

export type CapabilityStatus = 'verified' | 'provisional' | 'unsupported'

export interface CodecCapability {
  status: 'verified' | 'provisional'
  decoder: string
  note?: string
}

export interface CodecCapabilityResult {
  status: CapabilityStatus
  decoder: string
  note?: string
  codec: string
}

/**
 * 音频能力表:依据 libmedia 1.3.1 getWasmUrl 映射 + public/wasm/decode 实际文件,
 * 以及阶段 A / 既往真实播放验证结果标注状态。
 * - 已验证播放: AAC LC (item 10146)、AC3 (item 9966 切换音轨)、DTS base (item 9966 默认轨)
 * - Provisional : WASM 映射存在但未完成真实样本验证,或仅验证了部分 profile
 * - Unsupported : 无 WASM 映射(TrueHD / MLP / 未知编码)
 */
export const AUDIO_CODEC_CAPABILITIES: Readonly<Record<string, CodecCapability>> = {
  aac: { status: 'verified', decoder: 'aac.wasm', note: 'AAC LC real playback verified (item 10146)' },
  ac3: { status: 'verified', decoder: 'ac3.wasm', note: 'AC3 real playback verified (item 9966 track switch)' },
  dts: { status: 'verified', decoder: 'dca.wasm', note: 'DTS 5.1 base profile verified (item 9966)' },
  mp3: { status: 'provisional', decoder: 'mp3.wasm', note: 'WASM mapping present; real-media playback not verified' },
  flac: { status: 'provisional', decoder: 'flac.wasm', note: 'WASM mapping present; real-media playback not verified' },
  opus: { status: 'provisional', decoder: 'opus.wasm', note: 'WASM mapping present; real-media playback not verified' },
  vorbis: { status: 'provisional', decoder: 'vorbis.wasm', note: 'WASM mapping present; real-media playback not verified' },
  eac3: { status: 'provisional', decoder: 'eac3.wasm', note: 'WASM mapping present; no real-media sample verified' },
  dca: { status: 'provisional', decoder: 'dca.wasm', note: 'raw dca codec name not independently verified' },
  pcm_bluray: { status: 'provisional', decoder: 'pcm.wasm', note: 'WASM mapping present; no real-media sample verified' },
  pcm_s24le: { status: 'provisional', decoder: 'pcm.wasm', note: 'WASM mapping present; no real-media sample verified' },
}

export const VIDEO_CODEC_CAPABILITIES: Readonly<Record<string, CodecCapability>> = {
  h264: { status: 'verified', decoder: 'h264.wasm', note: 'H.264 real playback verified (item 10146)' },
  hevc: { status: 'verified', decoder: 'hevc.wasm', note: 'HEVC soft-decode verified in prior project tests' },
  av1: { status: 'provisional', decoder: 'av1.wasm', note: 'WASM mapping present; real-media playback not verified' },
  vp8: { status: 'provisional', decoder: 'vp8.wasm', note: 'WASM mapping present; real-media playback not verified' },
  vp9: { status: 'provisional', decoder: 'vp9.wasm', note: 'WASM mapping present; real-media playback not verified' },
  mpeg2video: { status: 'provisional', decoder: 'mpeg2video.wasm', note: 'WASM mapping present; real-media playback not verified' },
  mpeg4: { status: 'provisional', decoder: 'mpeg4.wasm', note: 'WASM mapping present; real-media playback not verified' },
  vvc: { status: 'provisional', decoder: 'vvc.wasm', note: 'WASM mapping present; real-media playback not verified' },
}

/** 已验证(真实样本通过) */
export const VERIFIED_WASM_AUDIO_CODECS: ReadonlySet<string> = new Set(
  Object.entries(AUDIO_CODEC_CAPABILITIES).filter(([, c]) => c.status === 'verified').map(([k]) => k),
)

/** 仅有 WASM 映射、尚缺真实样本验证 */
export const PROVISIONAL_WASM_AUDIO_CODECS: ReadonlySet<string> = new Set(
  Object.entries(AUDIO_CODEC_CAPABILITIES).filter(([, c]) => c.status === 'provisional').map(([k]) => k),
)

/** 所有允许尝试本地解码的音频编码 = verified ∪ provisional */
export const SUPPORTED_WASM_AUDIO_CODECS: ReadonlySet<string> = new Set([
  ...VERIFIED_WASM_AUDIO_CODECS,
  ...PROVISIONAL_WASM_AUDIO_CODECS,
])

/** 所有允许尝试本地解码的视频编码 = verified ∪ provisional */
export const SUPPORTED_WASM_VIDEO_CODECS: ReadonlySet<string> = new Set(Object.keys(VIDEO_CODEC_CAPABILITIES))

/** 兼容旧名称 */
export const VERIFIED_WASM_VIDEO_CODECS: ReadonlySet<string> = SUPPORTED_WASM_VIDEO_CODECS

/** 可直接交给 MemoryCacheIOLoader / libmedia 原始文件直连的容器 */
export const SUPPORTED_DIRECT_PLAY_CONTAINERS: ReadonlySet<string> = new Set([
  'mkv',
  'mp4',
  'm4v',
  'mov',
  'webm',
])

const CODEC_ALIASES: Record<string, string> = {
  h265: 'hevc',
  'h.265': 'hevc',
  avc: 'h264',
  'avc1': 'h264',
  hvc1: 'hevc',
  hev1: 'hevc',
  'ac-3': 'ac3',
  'e-ac3': 'eac3',
  'e-ac-3': 'eac3',
  'dts-hd': 'dts',
  dtshd: 'dts',
  'pcm-bluray': 'pcm_bluray',
}

export function normalizeCodecName(codec?: string): string {
  const raw = (codec ?? '').trim().toLowerCase()
  if (!raw) return ''
  const compact = raw.replace(/\s+/g, '')
  return CODEC_ALIASES[compact] ?? compact
}

export function normalizeContainer(container?: string): string {
  const raw = (container ?? '').trim().toLowerCase()
  if (!raw) return ''
  const first = raw.split(',')[0].trim()
  if (first === 'matroska') return 'mkv'
  if (first === 'mpeg4') return 'mp4'
  return first
}

export function getAudioCodecCapability(codec?: string, profile?: string): CodecCapabilityResult {
  const c = normalizeCodecName(codec)
  if (!c) return { status: 'unsupported', codec: c, decoder: '', note: 'missing codec name' }
  const base = AUDIO_CODEC_CAPABILITIES[c]
  if (!base) return { status: 'unsupported', codec: c, decoder: '', note: 'no local WASM/browser decoder mapping' }

  let status: 'verified' | 'provisional' = base.status
  let note = base.note
  const p = (profile ?? '').trim()
  if (status === 'verified' && p) {
    // 只有经过实际验证的 profile 才保持 verified;其他 profile 降为 provisional
    if (c === 'aac' && !/^lc$/i.test(p)) {
      status = 'provisional'
      note = `AAC profile "${p}" not individually verified locally`
    } else if ((c === 'dts' || c === 'dca') && !/^dts$/i.test(p)) {
      status = 'provisional'
      note = `DTS profile "${p}" not individually verified locally (dca.wasm mapping exists)`
    } else if (c === 'ac3' && !/^(ac-?3)$/i.test(p)) {
      status = 'provisional'
      note = `AC3 profile "${p}" not individually verified locally`
    }
  }
  return { status, codec: c, decoder: base.decoder, note }
}

export function getVideoCodecCapability(codec?: string): CodecCapabilityResult {
  const c = normalizeCodecName(codec)
  if (!c) return { status: 'unsupported', codec: c, decoder: '', note: 'missing codec name' }
  const base = VIDEO_CODEC_CAPABILITIES[c]
  if (!base) return { status: 'unsupported', codec: c, decoder: '', note: 'no local WASM/browser decoder mapping' }
  return { status: base.status, codec: c, decoder: base.decoder, note: base.note }
}

export function isAudioCodecLocallyDecodable(codec?: string, profile?: string): boolean {
  return getAudioCodecCapability(codec, profile).status !== 'unsupported'
}

export function isVideoCodecLocallyDecodable(codec?: string): boolean {
  return getVideoCodecCapability(codec).status !== 'unsupported'
}

export function isContainerDirectPlaySupported(container?: string): boolean {
  const c = normalizeContainer(container)
  if (!c) return false
  return SUPPORTED_DIRECT_PLAY_CONTAINERS.has(c)
}

export interface AudioTrackLike {
  index?: number
  codec?: string
  profile?: string
  channels?: number
  isDefault?: boolean
  language?: string
  title?: string
}

export interface AudioTrackSelection<T extends AudioTrackLike> {
  selected: T | null
  defaultTrack: T | null
  reason: 'default-local' | 'fallback-local' | 'none'
}

export interface SelectedAudioDescriptor {
  index?: number
  codec?: string
  channels?: number
  language?: string
  title?: string
}

/** libmedia getStreams() 暴露的音频流元数据 */
export interface LibAudioStreamMeta {
  channels?: number
  language?: string
  title?: string
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ja: 'ja', jpn: 'ja', jap: 'ja', japanese: 'ja',
  zh: 'zh', zho: 'zh', chi: 'zh', chs: 'zh', cht: 'zh', cmn: 'zh', chinese: 'zh',
  en: 'en', eng: 'en', english: 'en',
  ko: 'ko', kor: 'ko', korean: 'ko',
  fr: 'fr', fra: 'fr', fre: 'fr', french: 'fr',
  de: 'de', deu: 'de', ger: 'de', german: 'de',
  es: 'es', spa: 'es', spanish: 'es',
  ru: 'ru', rus: 'ru', russian: 'ru',
  pt: 'pt', por: 'pt', portuguese: 'pt',
  it: 'it', ita: 'it', italian: 'it',
  th: 'th', tha: 'th', thai: 'th',
  vi: 'vi', vie: 'vi', vietnamese: 'vi',
}

export function normalizeLanguageCode(lang?: string): string {
  const s = (lang ?? '').trim().toLowerCase()
  if (!s) return ''
  const base = s.split(/[-_]/)[0]
  return LANGUAGE_ALIASES[s] ?? LANGUAGE_ALIASES[base] ?? base
}

function normalizeTitleForCompare(title?: string): string {
  return (title ?? '').toLowerCase().replace(/[\s._\-\[\]()（）【】]+/g, '')
}

/**
 * 音频流索引无法精确匹配时的元数据核对:
 * 声道数必须一致(双方均有值时)、语言必须一致(双方均有值时)、
 * 标题必须互相包含(双方均有值时);任一项冲突则拒绝该候选。
 */
export function libAudioStreamMatchesDescriptor(
  selected: SelectedAudioDescriptor,
  meta: LibAudioStreamMeta,
): boolean {
  const selCh = Number(selected.channels ?? 0)
  const libCh = Number(meta.channels ?? 0)
  if (selCh > 0 && libCh > 0 && selCh !== libCh) return false

  const selLang = normalizeLanguageCode(selected.language)
  const libLang = normalizeLanguageCode(meta.language)
  if (selLang && libLang && selLang !== libLang) return false

  const selTitle = normalizeTitleForCompare(selected.title)
  const libTitle = normalizeTitleForCompare(meta.title)
  if (selTitle && libTitle && !selTitle.includes(libTitle) && !libTitle.includes(selTitle)) return false
  return true
}

export function isAudioTrackLocallyDecodable(track: Pick<AudioTrackLike, 'codec' | 'profile'>): boolean {
  return isAudioCodecLocallyDecodable(track.codec, track.profile)
}

/**
 * 统一音轨决策:默认轨可本地解码则用默认轨;否则从可本地解码的替代轨里
 * 优先选声道数最多的(保持 5.1 优于 2.0),再按索引稳定排序;没有则返回 null(由上层决定无声播放或提示)。
 */
export function pickPreferredAudioTrack<T extends AudioTrackLike>(
  streams: T[],
  options: { defaultIndex?: number } = {},
): AudioTrackSelection<T> {
  if (!streams.length) return { selected: null, defaultTrack: null, reason: 'none' }

  let defaultTrack: T | undefined
  if (options.defaultIndex !== undefined) {
    defaultTrack = streams.find((s) => s.index === options.defaultIndex)
  }
  if (!defaultTrack) defaultTrack = streams.find((s) => s.isDefault)
  if (!defaultTrack) defaultTrack = streams[0]

  if (isAudioTrackLocallyDecodable(defaultTrack)) {
    return { selected: defaultTrack, defaultTrack, reason: 'default-local' }
  }

  const decodable = streams
    .filter((s) => isAudioTrackLocallyDecodable(s))
    .sort((a, b) => {
      const byChannels = (b.channels ?? 0) - (a.channels ?? 0)
      if (byChannels !== 0) return byChannels
      return (a.index ?? Number.MAX_SAFE_INTEGER) - (b.index ?? Number.MAX_SAFE_INTEGER)
    })

  if (decodable.length > 0) {
    return { selected: decodable[0], defaultTrack, reason: 'fallback-local' }
  }
  return { selected: null, defaultTrack, reason: 'none' }
}
