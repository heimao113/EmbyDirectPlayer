/**
 * WebCodecs 硬件解码能力快速预检与会话缓存。
 *
 * 目的：
 * 像 Edge 无系统 HEVC 10bit 扩展时，libmedia 默认会先尝试 WebCodecs 硬解 → 报错
 * OperationError → 再试 WebCodecs 软解 → 报错 -10 → 异步回退 WASM 软解并丢掉首个关键帧，
 * 导致起播慢、触发二次 seek 与多次 decoder reset。
 *
 * 这里在起播前用原生 `VideoDecoder.isConfigSupported()` 做一次 <5ms 的探测并按编码规格
 * 缓存结果到 sessionStorage：明确不支持时直接跳过 WebCodecs，一步到位启动多线程 WASM 软解；
 * 支持的规格（如 H.264 / 已装扩展的 HEVC）则继续走满速硬解。
 */

export interface VideoCodecProbeInput {
  codec?: string
  profile?: string
  level?: number
  bitDepth?: number
  width?: number
  height?: number
}

export interface VideoCodecProbeResult {
  supported: boolean
  codecString: string
  reason: string
  cached: boolean
}

const CACHE_PREFIX = 'ewp/wc-probe:'

/** 根据 Emby MediaStream 构造 RFC 6381 WebCodecs codec 字符串 */
export function buildWebCodecsString(input: VideoCodecProbeInput): string | null {
  const c = (input.codec ?? '').trim().toLowerCase()
  const p = (input.profile ?? '').trim().toLowerCase()
  const bd = Number(input.bitDepth ?? 8) || 8
  const lvl = Number(input.level ?? 0) || 0

  if (c === 'hevc' || c === 'h265' || c === 'h.265' || c === 'hev1' || c === 'hvc1') {
    const isMain10 = bd >= 10 || p.includes('main 10') || p.includes('main10')
    const profileIdc = isMain10 ? 2 : 1
    const profileCompat = isMain10 ? 4 : 6
    // Emby level 常见为 120(L4.0) / 150(L5.0) / 153(L5.1)
    const levelIdc = lvl > 0 && lvl <= 255 ? lvl : 120
    return `hev1.${profileIdc}.${profileCompat}.L${levelIdc}.90`
  }

  if (c === 'h264' || c === 'avc' || c === 'avc1') {
    if (bd >= 10 || p.includes('high 10') || p.includes('high10')) {
      return 'avc1.6e0028'
    }
    if (p.includes('baseline')) return 'avc1.42e01f'
    if (p.includes('main')) return 'avc1.4d4028'
    return 'avc1.640028'
  }

  if (c === 'av1') {
    const bitStr = bd >= 10 ? '10' : '08'
    return `av01.0.08M.${bitStr}`
  }

  if (c === 'vp9') {
    const prof = bd >= 10 ? '02' : '00'
    const bitStr = bd >= 10 ? '10' : '08'
    return `vp09.${prof}.41.${bitStr}`
  }

  return null
}

function readCache(key: string): boolean | null {
  try {
    const v = sessionStorage.getItem(CACHE_PREFIX + key)
    if (v === '1') return true
    if (v === '0') return false
  } catch { /* ignore */ }
  return null
}

function writeCache(key: string, supported: boolean): void {
  try {
    sessionStorage.setItem(CACHE_PREFIX + key, supported ? '1' : '0')
  } catch { /* ignore */ }
}

/**
 * 探测当前浏览器是否支持指定视频流的 WebCodecs 解码。
 * - 无法构造 codecString 时返回 supported=true（交给 libmedia 自行判断，不做误杀）；
 * - `VideoDecoder` 不存在时返回 supported=false。
 */
export async function probeWebCodecsVideoSupport(
  input: VideoCodecProbeInput,
): Promise<VideoCodecProbeResult> {
  const codecString = buildWebCodecsString(input)
  if (!codecString) {
    return { supported: true, codecString: '', reason: 'unmapped-codec', cached: false }
  }

  const VD = (globalThis as {
    VideoDecoder?: {
      isConfigSupported?: (cfg: {
        codec: string
        codedWidth?: number
        codedHeight?: number
        hardwareAcceleration?: 'no-preference' | 'prefer-hardware' | 'prefer-software'
      }) => Promise<{ supported?: boolean }>
    }
  }).VideoDecoder

  if (!VD || typeof VD.isConfigSupported !== 'function') {
    return { supported: false, codecString, reason: 'no-webcodecs', cached: false }
  }

  const w = Number(input.width ?? 0) || 1920
  const h = Number(input.height ?? 0) || 1080
  const cacheKey = `${codecString}|${w >= 3000 ? '4k' : 'hd'}`
  const cached = readCache(cacheKey)
  if (cached !== null) {
    return { supported: cached, codecString, reason: 'session-cache', cached: true }
  }

  try {
    const hw = await VD.isConfigSupported({
      codec: codecString,
      codedWidth: w,
      codedHeight: h,
      hardwareAcceleration: 'prefer-hardware',
    })
    if (hw?.supported) {
      writeCache(cacheKey, true)
      return { supported: true, codecString, reason: 'prefer-hardware', cached: false }
    }
    const sw = await VD.isConfigSupported({
      codec: codecString,
      codedWidth: w,
      codedHeight: h,
      hardwareAcceleration: 'prefer-software',
    })
    const ok = Boolean(sw?.supported)
    writeCache(cacheKey, ok)
    return {
      supported: ok,
      codecString,
      reason: ok ? 'prefer-software' : 'unsupported',
      cached: false,
    }
  } catch {
    writeCache(cacheKey, false)
    return { supported: false, codecString, reason: 'probe-threw', cached: false }
  }
}

/**
 * 运行时负反馈：当 libmedia 的 WebCodecs 实际 configure()/decode() 失败并回退 WASM 软解时调用，
 * 将该规格标记为当前会话不支持，后续切集 / 刷新 / hardReload 直接跳过 WebCodecs，一步进 WASM。
 */
export function markWebCodecsUnsupported(input: VideoCodecProbeInput): void {
  const codecString = buildWebCodecsString(input)
  if (!codecString) return
  const w = Number(input.width ?? 0) || 1920
  const cacheKey = `${codecString}|${w >= 3000 ? '4k' : 'hd'}`
  writeCache(cacheKey, false)
}
