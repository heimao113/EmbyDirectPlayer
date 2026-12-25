/**
 * Emby DeviceProfile:严格零转码模式只声明本地实际可解码的 Direct Play 能力。
 *
 * - DirectPlayProfiles 的音频/视频编码与 playbackPolicy 的已验证 WASM 解码器表对齐;
 * - 不声明 TranscodingProfiles,不向 Emby 申请视频转码/音频转码/Remux/字幕烧录;
 * - SubtitleProfiles 只声明 External(文本字幕由前端提取),不声明 Encode。
 */
import {
  SUPPORTED_WASM_AUDIO_CODECS,
  SUPPORTED_WASM_VIDEO_CODECS,
  isAudioCodecLocallyDecodable,
  pickPreferredAudioTrack,
  type AudioTrackLike,
} from './playbackPolicy'

/** 兼容旧导出:实际以 SUPPORTED_WASM_AUDIO_CODECS(verified ∪ provisional)为准 */
export const LOCAL_AUDIO_CODECS: ReadonlySet<string> = SUPPORTED_WASM_AUDIO_CODECS

export function buildDeviceProfile(_supportsAc3 = false) {
  const audio = Array.from(SUPPORTED_WASM_AUDIO_CODECS).join(',')
  const videoAll = Array.from(SUPPORTED_WASM_VIDEO_CODECS).join(',')

  return {
    MaxStreamingBitrate: 140000000,
    MaxStaticBitrate: 140000000,

    DirectPlayProfiles: [
      { Container: 'mkv', Type: 'Video', VideoCodec: videoAll, AudioCodec: audio },
      { Container: 'mp4,m4v,mov', Type: 'Video', VideoCodec: videoAll, AudioCodec: audio },
      { Container: 'webm', Type: 'Video', VideoCodec: 'vp8,vp9,av1', AudioCodec: 'opus,vorbis' },
      { Container: 'mp3,flac,ogg,m4a', Type: 'Audio', AudioCodec: audio },
    ],

    // 严格零转码模式下不向服务器声明任何 TranscodingProfiles
    TranscodingProfiles: [],

    // 只声明 External(服务器把文本字幕抽出来单独发),不声明 Encode(烧录字幕)
    SubtitleProfiles: [
      { Format: 'ass', Method: 'External' },
      { Format: 'ssa', Method: 'External' },
      { Format: 'srt', Method: 'External' },
      { Format: 'subrip', Method: 'External' },
      { Format: 'vtt', Method: 'External' },
    ],
  }
}

/** Edge 对 AC3/EAC3 有系统级原生解码支持;仅用于诊断参考,WASM 解码能力见 playbackPolicy */
export function detectAc3Support(): boolean {
  try {
    const v = document.createElement('video')
    return (
      v.canPlayType('audio/mp4; codecs="ac-3"') !== '' ||
      v.canPlayType('video/mp4; codecs="ac-3"') !== ''
    )
  } catch {
    return false
  }
}

/** 判断音频编码是否本地可解;兼容旧签名,详见 playbackPolicy.isAudioCodecLocallyDecodable */
export function isAudioLocallyDecodable(codec: string | undefined, _supportsAc3?: boolean, profile?: string): boolean {
  return isAudioCodecLocallyDecodable(codec, profile)
}

export type AudioStreamLike = AudioTrackLike

/** 兼容旧调用:统一委托给 playbackPolicy.pickPreferredAudioTrack */
export function pickPreferredAudioIndex(
  streams: AudioStreamLike[],
  _supportsAc3?: boolean,
  defaultIndex?: number,
): number | undefined {
  return pickPreferredAudioTrack(streams, { defaultIndex }).selected?.index
}
