/**
 * PlaybackResolver:统一处理 Emby MediaSource 选择、Direct Play 校验、音轨选择与严格零转码策略。
 *
 * 严格模式只允许:
 * - Emby 标记 SupportsDirectPlay === true 的原始媒体源;
 * - 本地播放器支持的文件容器(拒绝 bluray 目录等伪 DirectPlay);
 * - 本地 WASM/浏览器能解码的视频编码;
 * - 本地能解码的音频轨(默认轨不可解时自动找片内可解码替代轨;没有则返回可无声播放的提示)。
 *
 * 不读取、不消费 TranscodingUrl / DirectStreamUrl;绝不在失败时回退到服务器转码或 Remux。
 */
import type { BaseItem, MediaSource, MediaStream, PlaybackInfoResponse } from '../api/types'
import type { EmbyApi } from '../api/emby'
import {
  STRICT_ZERO_TRANSCODE_POLICY,
  type CapabilityStatus,
  type PlaybackPolicy,
  getAudioCodecCapability,
  getVideoCodecCapability,
  isContainerDirectPlaySupported,
  normalizeContainer,
  pickPreferredAudioTrack,
} from './playbackPolicy'

export type PlaybackErrorCode =
  | 'no-media-source'
  | 'container-unsupported'
  | 'video-stream-missing'
  | 'video-codec-unsupported'
  | 'direct-stream-forbidden'
  | 'direct-play-unavailable'
  | 'transcode-forbidden'
  | 'no-local-audio'
  | 'policy-conflict'

export interface PlaybackDiagnostics {
  policy: PlaybackPolicy
  requestedMediaSourceId?: string
  mediaSourceId?: string
  container?: string
  supportsDirectPlay?: boolean
  supportsDirectStream?: boolean
  supportsTranscoding?: boolean
  videoIndex?: number
  videoCodec?: string
  videoCapabilityStatus?: CapabilityStatus
  videoCapabilityNote?: string
  defaultAudioIndex?: number
  defaultAudioCodec?: string
  selectedAudioIndex?: number
  selectedAudioCodec?: string
  selectedAudioProfile?: string
  selectedAudioChannels?: number
  audioCapabilityStatus?: CapabilityStatus
  audioCapabilityNote?: string
  audioMode?: 'local' | 'silent'
  audioSelectionReason?: 'default-local' | 'fallback-local' | 'none'
  audioNotice?: string
  warnings: string[]
}

export interface ResolvedDirectPlay {
  ok: true
  method: 'DirectPlay'
  mediaSource: MediaSource
  container: string
  url: string
  ext: string
  audioMode: 'local' | 'silent'
  selectedAudio?: MediaStream
  selectedAudioIndex?: number
  notice?: string
  diagnostics: PlaybackDiagnostics
}

export interface PlaybackResolutionError {
  ok: false
  code: PlaybackErrorCode
  message: string
  detail?: string
  /** 视频本身可本地播放,用户可选择无声播放 */
  canSilentPlay?: boolean
  mediaSource?: MediaSource
  diagnostics: PlaybackDiagnostics
}

export type PlaybackResolution = ResolvedDirectPlay | PlaybackResolutionError

export interface ResolvePlaybackParams {
  itemId: string
  item?: BaseItem
  info: PlaybackInfoResponse
  requestedMediaSourceId?: string
  api: Pick<EmbyApi, 'mediaUrl'>
  policy?: PlaybackPolicy | Readonly<PlaybackPolicy>
  /** 用户已确认无声播放时传 true */
  allowSilentAudio?: boolean
}

function audioSummary(stream: MediaStream | undefined): string {
  if (!stream) return '未知音轨'
  const codec = (stream.Codec ?? 'unknown').toUpperCase()
  const profile = stream.Profile ? ` ${stream.Profile}` : ''
  return `#${stream.Index} ${codec}${profile}`
}

export function resolvePlayback(params: ResolvePlaybackParams): PlaybackResolution {
  const policy: PlaybackPolicy = { ...(params.policy ?? STRICT_ZERO_TRANSCODE_POLICY) }
  const diagnostics: PlaybackDiagnostics = { policy, warnings: [] }

  if (
    !policy.allowDirectPlay ||
    policy.allowDirectStream ||
    policy.allowVideoTranscode ||
    policy.allowAudioTranscode ||
    policy.allowSubtitleBurnIn
  ) {
    return {
      ok: false,
      code: 'policy-conflict',
      message: '当前播放策略与严格零转码约束不一致,已阻止播放。',
      detail: '严格模式只允许 Direct Play,不允许 Direct Stream/转码/字幕烧录。',
      diagnostics,
    }
  }

  const sources = params.info.MediaSources ?? []
  const ms: MediaSource | undefined =
    (params.requestedMediaSourceId ? sources.find((m) => m.Id === params.requestedMediaSourceId) : undefined) ??
    sources[0]
  diagnostics.requestedMediaSourceId = params.requestedMediaSourceId || undefined
  diagnostics.mediaSourceId = ms?.Id

  if (!ms) {
    return {
      ok: false,
      code: 'no-media-source',
      message: 'Emby 没有返回可用的媒体源。',
      diagnostics,
    }
  }

  diagnostics.supportsDirectPlay = ms.SupportsDirectPlay
  diagnostics.supportsDirectStream = ms.SupportsDirectStream
  diagnostics.supportsTranscoding = ms.SupportsTranscoding

  const container = normalizeContainer(ms.Container)
  diagnostics.container = container
  if (!container || !isContainerDirectPlaySupported(container)) {
    return {
      ok: false,
      code: 'container-unsupported',
      message: `当前媒体容器（${ms.Container || '未知'}）不支持本地 Direct Play,严格零转码模式不会让服务器重封装或转码。`,
      mediaSource: ms,
      diagnostics,
    }
  }

  const streams = ms.MediaStreams ?? []
  const video = streams.find((s) => s.Type === 'Video')
  diagnostics.videoIndex = video?.Index
  diagnostics.videoCodec = video?.Codec
  if (!video) {
    return {
      ok: false,
      code: 'video-stream-missing',
      message: '媒体源中没有可用视频流。',
      mediaSource: ms,
      diagnostics,
    }
  }
  const videoCap = getVideoCodecCapability(video.Codec)
  diagnostics.videoCapabilityStatus = videoCap.status
  diagnostics.videoCapabilityNote = videoCap.note
  if (videoCap.status === 'unsupported') {
    return {
      ok: false,
      code: 'video-codec-unsupported',
      message: `视频编码 ${(video.Codec ?? '未知').toUpperCase()} 无法在本地解码,严格零转码模式不会启动服务器转码。`,
      detail: `视频流 #${video.Index} ${video.Codec ?? ''} ${video.Profile ?? ''}`.trim(),
      mediaSource: ms,
      diagnostics,
    }
  }
  if (videoCap.status === 'provisional') {
    const msg = `视频编码 ${(video.Codec ?? '').toUpperCase()} 为 Provisional 支持（${videoCap.note ?? '缺少真实样本验证'}）`
    diagnostics.warnings.push(msg)
    console.warn('[playback] provisional video capability:', msg)
  }

  // 严格模式不使用 DirectStream / Transcoding;如果 Emby 明确标记不支持 DirectPlay,直接拒绝。
  if (ms.SupportsDirectPlay !== true) {
    const code: PlaybackErrorCode = ms.SupportsDirectStream
      ? 'direct-stream-forbidden'
      : ms.SupportsTranscoding
        ? 'transcode-forbidden'
        : 'direct-play-unavailable'
    const detail = [
      `SupportsDirectPlay=${String(ms.SupportsDirectPlay)}`,
      `SupportsDirectStream=${String(ms.SupportsDirectStream)}`,
      `SupportsTranscoding=${String(ms.SupportsTranscoding)}`,
    ].join(', ')
    return {
      ok: false,
      code,
      message: 'Emby 判定该媒体源不支持 Direct Play;严格零转码模式禁止 Direct Stream/Remux 和服务器转码。',
      detail,
      mediaSource: ms,
      diagnostics,
    }
  }

  const audioStreams = streams.filter((s) => s.Type === 'Audio')
  const defaultAudioIndex =
    ms.DefaultAudioStreamIndex !== undefined && audioStreams.some((s) => s.Index === ms.DefaultAudioStreamIndex)
      ? ms.DefaultAudioStreamIndex
      : audioStreams.find((s) => s.IsDefault)?.Index ?? audioStreams[0]?.Index
  const selection = pickPreferredAudioTrack(
    audioStreams.map((s) => ({
      index: s.Index,
      codec: s.Codec,
      profile: s.Profile,
      channels: s.Channels,
      isDefault: s.IsDefault,
      language: s.Language,
      stream: s,
    })),
    { defaultIndex: defaultAudioIndex },
  )
  const defaultAudio = selection.defaultTrack?.stream
  diagnostics.defaultAudioIndex = defaultAudio?.Index ?? defaultAudioIndex
  diagnostics.defaultAudioCodec = defaultAudio?.Codec
  diagnostics.audioSelectionReason = selection.reason
  if (!selection.selected) {
    const defaultCap = getAudioCodecCapability(defaultAudio?.Codec, defaultAudio?.Profile)
    diagnostics.audioCapabilityStatus = defaultCap.status
    diagnostics.audioCapabilityNote = defaultCap.note
  }

  const ext = container
  const url = params.api.mediaUrl(`/emby/Videos/${params.itemId}/stream`, {
    Static: true,
    MediaSourceId: ms.Id,
    PlaySessionId: params.info.PlaySessionId ?? '',
  })

  if (selection.selected) {
    const selected = selection.selected.stream
    diagnostics.selectedAudioIndex = selected.Index
    diagnostics.selectedAudioCodec = selected.Codec
    diagnostics.selectedAudioProfile = selected.Profile
    diagnostics.selectedAudioChannels = selected.Channels
    const audioCap = getAudioCodecCapability(selected.Codec, selected.Profile)
    diagnostics.audioCapabilityStatus = audioCap.status
    diagnostics.audioCapabilityNote = audioCap.note
    if (audioCap.status === 'provisional') {
      const msg = `音频编码 ${(selected.Codec ?? '').toUpperCase()}${selected.Profile ? ` ${selected.Profile}` : ''} 为 Provisional 支持（${audioCap.note ?? '缺少真实样本验证'}）`
      diagnostics.warnings.push(msg)
      console.warn('[playback] provisional audio capability:', msg)
    }
    diagnostics.audioMode = 'local'
    let notice: string | undefined
    if (selection.reason === 'fallback-local' && defaultAudio && selected.Index !== defaultAudio.Index) {
      notice = `默认音轨（${audioSummary(defaultAudio)}）无法本地解码，已自动切换到可本地解码的音轨（${audioSummary(selected)}）。`
      diagnostics.audioNotice = notice
      diagnostics.warnings.push(notice)
    }
    return {
      ok: true,
      method: 'DirectPlay',
      mediaSource: ms,
      container,
      url,
      ext,
      audioMode: 'local',
      selectedAudio: selected,
      selectedAudioIndex: selected.Index,
      notice,
      diagnostics,
    }
  }

  // 没有任何可本地解码的音轨
  const defaultDesc = defaultAudio ? audioSummary(defaultAudio) : '无音轨'
  if (params.allowSilentAudio) {
    const notice = `未找到可本地解码的音轨（${defaultDesc}）。已按你的选择进行无声播放，不会调用服务器转码。`
    diagnostics.audioMode = 'silent'
    diagnostics.audioNotice = notice
    diagnostics.warnings.push(notice)
    return {
      ok: true,
      method: 'DirectPlay',
      mediaSource: ms,
      container,
      url,
      ext,
      audioMode: 'silent',
      selectedAudio: undefined,
      selectedAudioIndex: undefined,
      notice,
      diagnostics,
    }
  }

  diagnostics.audioMode = 'silent'
  diagnostics.audioNotice = '未找到可本地解码的音轨,可选择无声播放。'
  return {
    ok: false,
    code: 'no-local-audio',
    message: `当前媒体源没有可本地解码的音轨（${defaultDesc}）。严格零转码模式不会调用服务器音频转码；${'视频可本地播放，可选择无声播放。'}`,
    detail: `audio=${audioStreams.map((s) => `${s.Index}:${s.Codec}${s.Profile ? `/${s.Profile}` : ''}`).join(',') || 'none'}`,
    canSilentPlay: true,
    mediaSource: ms,
    diagnostics,
  }
}
