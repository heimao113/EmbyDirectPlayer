/**
 * HTTP Range 能力探测与响应校验(纯函数 + fetch 探测,不依赖 libmedia)。
 *
 * 严格模式只允许原始文件 Range 直连;对于不规范反代:
 * - 206 且 Content-Range 合法 → 使用 MemoryCacheIOLoader 缓存;
 * - 206 但 Content-Range/Content-Length 无法可靠读取,或非零 Range 不返回 206 → 回退内置加载器(不污染缓存);
 * - 200 忽略 Range / 范围不一致 → 禁止写入分块缓存,回退内置顺序加载器;
 * - ETag/Last-Modified 或总长度变化 → 上层清空旧缓存,禁止混合两个版本的数据。
 */

export interface RangeProbeSuccess {
  mode: 'cache'
  totalSize: number
  etag: string
  lastModified: string
  /**
   * 浏览器是否能直接读取 Content-Range 响应头。
   * 跨域请求时若服务端未设置 Access-Control-Expose-Headers: Content-Range,
   * 浏览器会隐藏该响应头;此时只能在探测通过后依赖「206 + Content-Length 精确等于请求长度」校验。
   */
  contentRangeExposed: boolean
}

export interface RangeProbeFallback {
  mode: 'builtin'
  reason: string
  totalSize?: number
  etag?: string
  lastModified?: string
}

export interface RangeProbeError {
  mode: 'error'
  reason: string
  status?: number
}

export type RangeProbeResult = RangeProbeSuccess | RangeProbeFallback | RangeProbeError

export interface ParsedContentRange {
  start: number
  end: number
  total: number
}

export function parseContentRange(header: string | null | undefined): ParsedContentRange | null {
  if (!header) return null
  const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(header)
  if (!m) return null
  const start = Number(m[1])
  const end = Number(m[2])
  const total = Number(m[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null
  if (start < 0 || end < start || total <= 0 || end >= total) return null
  return { start, end, total }
}

export interface RangeResponseHeaders {
  status: number
  contentRange: string | null
  contentLength: string | null
  etag: string | null
  lastModified: string | null
}

export interface RangeValidationContext {
  expectedStart: number
  expectedEnd: number
  totalSize: number | null
  etag: string
  lastModified: string
  /** 探测阶段已确认 Content-Range 被跨域隐藏,但 206 + Content-Length 语义可用 */
  allowLengthOnly?: boolean
}

export type RangeValidationResult =
  | {
      ok: true
      range: ParsedContentRange
      /** 该响应体按 Content-Range 应包含的字节数 */
      expectedBytes: number
      /** 版本标识(ETag/Last-Modified/总长度)发生变化,需要清空旧缓存 */
      versionChanged: boolean
      etag: string
      lastModified: string
      totalSize: number
    }
  | {
      ok: false
      reason: string
      /** 是否属于可由内置加载器兜底的响应不规范(而不是致命网络/鉴权错误) */
      fallback: boolean
    }

function normalizeValidator(v: string | null | undefined): string {
  return (v ?? '').trim()
}

export function validateRangeResponse(
  res: RangeResponseHeaders,
  ctx: RangeValidationContext,
): RangeValidationResult {
  if (res.status === 200) {
    return { ok: false, reason: '服务器忽略 Range 请求(返回 200 完整响应)', fallback: true }
  }
  if (res.status !== 206) {
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return { ok: false, reason: `HTTP ${res.status}`, fallback: false }
    }
    return { ok: false, reason: `Range 请求返回了非 206 状态码 HTTP ${res.status}`, fallback: res.status >= 500 || res.status === 416 }
  }

  const clRaw0 = normalizeValidator(res.contentLength)
  const range = parseContentRange(res.contentRange)
  if (!range) {
    if (res.contentRange) {
      return { ok: false, reason: `无法解析 Content-Range: ${res.contentRange}`, fallback: true }
    }
    // 跨域未暴露 Content-Range:探测阶段已验证服务器支持精确 Range,这里用
    // 「206 + Content-Length 必须精确等于本次请求字节数」作为替代校验,避免写入错误分块。
    if (ctx.allowLengthOnly) {
      const expected = ctx.expectedEnd - ctx.expectedStart + 1
      if (expected <= 0 || ctx.totalSize === null) {
        return { ok: false, reason: '无法确定 Range 期望长度或文件总长度', fallback: true }
      }
      const cl = Number(clRaw0)
      if (!clRaw0 || !Number.isSafeInteger(cl) || cl !== expected) {
        return {
          ok: false,
          reason: `206 响应缺少 Content-Range,且 Content-Length(${clRaw0 || '缺失'})与请求字节数(${expected})不一致`,
          fallback: true,
        }
      }
      const resEtag = normalizeValidator(res.etag)
      const resLastModified = normalizeValidator(res.lastModified)
      const etagChanged = Boolean(resEtag && ctx.etag && resEtag !== ctx.etag)
      const lastModifiedChanged = Boolean(resLastModified && ctx.lastModified && resLastModified !== ctx.lastModified)
      return {
        ok: true,
        range: { start: ctx.expectedStart, end: ctx.expectedEnd, total: ctx.totalSize },
        expectedBytes: expected,
        versionChanged: etagChanged || lastModifiedChanged,
        etag: resEtag || ctx.etag,
        lastModified: resLastModified || ctx.lastModified,
        totalSize: ctx.totalSize,
      }
    }
    return {
      ok: false,
      reason: '206 响应缺少 Content-Range 响应头',
      fallback: true,
    }
  }
  if (range.start !== ctx.expectedStart) {
    return {
      ok: false,
      reason: `Content-Range 起点不匹配(期望 ${ctx.expectedStart}, 实际 ${range.start})`,
      fallback: true,
    }
  }
  if (range.end > ctx.expectedEnd) {
    return {
      ok: false,
      reason: `Content-Range 终点超出请求范围(请求 ${ctx.expectedEnd}, 实际 ${range.end})`,
      fallback: true,
    }
  }

  const expectedBytes = range.end - range.start + 1
  const clRaw = normalizeValidator(res.contentLength)
  if (clRaw) {
    const cl = Number(clRaw)
    if (!Number.isSafeInteger(cl) || cl < 0 || cl !== expectedBytes) {
      return {
        ok: false,
        reason: `Content-Length(${clRaw}) 与 Content-Range 字节数(${expectedBytes})不一致`,
        fallback: true,
      }
    }
  }

  const resEtag = normalizeValidator(res.etag)
  const resLastModified = normalizeValidator(res.lastModified)
  const etagChanged = Boolean(resEtag && ctx.etag && resEtag !== ctx.etag)
  const lastModifiedChanged = Boolean(resLastModified && ctx.lastModified && resLastModified !== ctx.lastModified)
  const totalChanged = ctx.totalSize !== null && range.total !== ctx.totalSize
  const versionChanged = etagChanged || lastModifiedChanged || totalChanged

  return {
    ok: true,
    range,
    expectedBytes,
    versionChanged,
    etag: resEtag || ctx.etag,
    lastModified: resLastModified || ctx.lastModified,
    totalSize: range.total,
  }
}

async function cancelBody(res: Response | null): Promise<void> {
  try { await res?.body?.cancel() } catch { /* ignore */ }
}

function headerValidators(res: Response | null): { etag: string; lastModified: string } {
  return {
    etag: normalizeValidator(res?.headers.get('etag')),
    lastModified: normalizeValidator(res?.headers.get('last-modified')),
  }
}

/**
 * 在创建 MemoryCacheIOLoader 前探测服务器 Range 语义:
 * 1) HEAD 获取长度/校验器(失败不视为致命,继续用 Range 探测);
 * 2) Range: bytes=0-1 验证 206 + Content-Range;
 * 3) 文件足够大时再做一次非零 Range 探测,确认不是只有 0 字节特例。
 */
export async function probeRangeSupport(
  url: string,
  headers: Record<string, string> = {},
): Promise<RangeProbeResult> {
  // HEAD 只是用来交叉核对长度/版本信息;部分反代不支持 HEAD,
  // 失败时降级为仅使用 GET Range 探测,不能因为 HEAD 失败就阻断可播放源。
  let headRes: Response | null = null
  try {
    headRes = await fetch(url, { method: 'HEAD', headers, cache: 'no-store', mode: 'cors' })
  } catch {
    headRes = null
  }

  const headValidators = headerValidators(headRes)
  let headTotal: number | null = null
  if (headRes) {
    if (headRes.status === 401 || headRes.status === 403 || headRes.status === 404) {
      return { mode: 'error', reason: `HEAD 返回 HTTP ${headRes.status}`, status: headRes.status }
    }
    if (headRes.ok) {
      const cl = normalizeValidator(headRes.headers.get('content-length'))
      if (cl) {
        const n = Number(cl)
        if (Number.isSafeInteger(n) && n > 0) headTotal = n
      }
    }
  }

  let probe: Response | null = null
  try {
    probe = await fetch(url, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-1' },
      cache: 'no-store',
      mode: 'cors',
    })
  } catch (e) {
    return { mode: 'error', reason: `Range 探测请求失败: ${String((e as Error)?.message ?? e)}` }
  }

  if (probe.status === 200) {
    await cancelBody(probe)
    return {
      mode: 'builtin',
      reason: '服务器忽略 Range 请求(返回 200 完整响应),无法安全使用分块缓存',
      totalSize: headTotal ?? undefined,
      etag: headValidators.etag || undefined,
      lastModified: headValidators.lastModified || undefined,
    }
  }
  if (probe.status !== 206) {
    const status = probe.status
    await cancelBody(probe)
    if (status === 401 || status === 403 || status === 404) {
      return { mode: 'error', reason: `Range 探测返回 HTTP ${status}`, status }
    }
    return {
      mode: 'builtin',
      reason: `Range 探测返回非标准状态码 HTTP ${status}`,
      totalSize: headTotal ?? undefined,
    }
  }

  const range = parseContentRange(probe.headers.get('content-range'))
  const probeValidators = headerValidators(probe)
  const probeCl = normalizeValidator(probe.headers.get('content-length'))
  await cancelBody(probe)

  if (!range) {
    // 浏览器跨域未暴露 Content-Range(Emby 默认 CORS 即如此),但 206 + Content-Length
    // 仍可读取:只有 HEAD 总长度、Content-Length 精确匹配、且非零 Range 探测也通过时
    // 才允许进入 length-only 缓存模式;否则回退内置加载器。
    if (probe.headers.get('content-range')) {
      return {
        mode: 'builtin',
        reason: '服务器返回 206 但 Content-Range 无法解析',
        totalSize: headTotal ?? undefined,
      }
    }
    if (headTotal === null) {
      return {
        mode: 'builtin',
        reason: '206 响应缺少 Content-Range,且无法通过 HEAD 获取文件总长度',
      }
    }
    if (!probeCl || Number(probeCl) !== 2) {
      return {
        mode: 'builtin',
        reason: `206 响应缺少 Content-Range,且 Content-Length(${probeCl || '缺失'})无法确认 Range 语义`,
        totalSize: headTotal,
      }
    }
    if (headTotal > 8192) {
      const start = Math.max(0, Math.min(headTotal - 2048, 4096))
      const end = Math.min(headTotal - 1, start + 2047)
      const expected = end - start + 1
      let lenRes: Response | null = null
      try {
        lenRes = await fetch(url, {
          method: 'GET',
          headers: { ...headers, Range: `bytes=${start}-${end}` },
          cache: 'no-store',
          mode: 'cors',
        })
        const status = lenRes.status
        const lenCl = normalizeValidator(lenRes.headers.get('content-length'))
        const hasRangeHeader = lenRes.headers.get('content-range')
        await cancelBody(lenRes)
        if (status !== 206 || hasRangeHeader || !lenCl || Number(lenCl) !== expected) {
          return {
            mode: 'builtin',
            reason: `非零 Range 探测无法确认(HTTP ${status}, Content-Length ${lenCl || '缺失'}, 期望 ${expected})`,
            totalSize: headTotal,
          }
        }
      } catch (e) {
        await cancelBody(lenRes)
        return {
          mode: 'builtin',
          reason: `非零 Range 探测失败: ${String((e as Error)?.message ?? e)}`,
          totalSize: headTotal,
        }
      }
    }
    if (
      headValidators.etag && probeValidators.etag && headValidators.etag !== probeValidators.etag
    ) {
      return { mode: 'builtin', reason: 'HEAD 与 Range 探测的 ETag 不一致(媒体版本发生变化)', totalSize: headTotal }
    }
    if (
      headValidators.lastModified && probeValidators.lastModified &&
      headValidators.lastModified !== probeValidators.lastModified
    ) {
      return { mode: 'builtin', reason: 'HEAD 与 Range 探测的 Last-Modified 不一致(媒体版本发生变化)', totalSize: headTotal }
    }
    return {
      mode: 'cache',
      totalSize: headTotal,
      etag: probeValidators.etag || headValidators.etag,
      lastModified: probeValidators.lastModified || headValidators.lastModified,
      contentRangeExposed: false,
    }
  }
  if (range.start !== 0 || range.end !== 1) {
    return {
      mode: 'builtin',
      reason: `Range 探测返回范围不符合请求(期望 0-1, 实际 ${range.start}-${range.end})`,
      totalSize: range.total,
    }
  }
  if (probeCl && Number(probeCl) !== 2) {
    return {
      mode: 'builtin',
      reason: `Range 探测 Content-Length(${probeCl}) 与范围字节数(2)不一致`,
      totalSize: range.total,
    }
  }
  if (headTotal !== null && headTotal !== range.total) {
    return {
      mode: 'builtin',
      reason: `HEAD Content-Length(${headTotal}) 与 Content-Range 总长度(${range.total})不一致`,
      totalSize: range.total,
    }
  }
  if (
    headValidators.etag && probeValidators.etag && headValidators.etag !== probeValidators.etag
  ) {
    return {
      mode: 'builtin',
      reason: 'HEAD 与 Range 探测的 ETag 不一致(媒体版本发生变化)',
      totalSize: range.total,
    }
  }
  if (
    headValidators.lastModified && probeValidators.lastModified &&
    headValidators.lastModified !== probeValidators.lastModified
  ) {
    return {
      mode: 'builtin',
      reason: 'HEAD 与 Range 探测的 Last-Modified 不一致(媒体版本发生变化)',
      totalSize: range.total,
    }
  }

  // 非零位置 Range 探测(避免只有 bytes=0-1 特例可用的情况)
  if (range.total > 8192) {
    const midStart = Math.max(0, Math.min(range.total - 2048, 4096))
    const midEnd = Math.min(range.total - 1, midStart + 2047)
    let midRes: Response | null = null
    try {
      midRes = await fetch(url, {
        method: 'GET',
        headers: { ...headers, Range: `bytes=${midStart}-${midEnd}` },
        cache: 'no-store',
        mode: 'cors',
      })
      if (midRes.status !== 206) {
        const status = midRes.status
        await cancelBody(midRes)
        if (status === 401 || status === 403 || status === 404) {
          return { mode: 'error', reason: `非零 Range 探测返回 HTTP ${status}`, status }
        }
        return {
          mode: 'builtin',
          reason: `非零 Range 探测返回 HTTP ${status}(未返回 206)`,
          totalSize: range.total,
        }
      }
      const midRange = parseContentRange(midRes.headers.get('content-range'))
      const midValidators = headerValidators(midRes)
      await cancelBody(midRes)
      if (!midRange || midRange.start !== midStart || midRange.end > midEnd || midRange.total !== range.total) {
        return {
          mode: 'builtin',
          reason: '非零 Range 探测的 Content-Range 与请求不一致',
          totalSize: range.total,
        }
      }
      const midCl = normalizeValidator(midRes.headers.get('content-length'))
      if (midCl && Number(midCl) !== midRange.end - midRange.start + 1) {
        return {
          mode: 'builtin',
          reason: `非零 Range 探测 Content-Length(${midCl}) 与 Content-Range 字节数不一致`,
          totalSize: range.total,
        }
      }
      if (midValidators.etag && probeValidators.etag && midValidators.etag !== probeValidators.etag) {
        return {
          mode: 'builtin',
          reason: '非零 Range 的 ETag 与首个 Range 不一致(媒体版本发生变化)',
          totalSize: range.total,
        }
      }
      if (
        midValidators.lastModified && probeValidators.lastModified &&
        midValidators.lastModified !== probeValidators.lastModified
      ) {
        return {
          mode: 'builtin',
          reason: '非零 Range 的 Last-Modified 与首个 Range 不一致(媒体版本发生变化)',
          totalSize: range.total,
        }
      }
    } catch (e) {
      await cancelBody(midRes)
      return { mode: 'error', reason: `非零 Range 探测失败: ${String((e as Error)?.message ?? e)}` }
    }
  }

  return {
    mode: 'cache',
    totalSize: range.total,
    etag: probeValidators.etag || headValidators.etag,
    lastModified: probeValidators.lastModified || headValidators.lastModified,
    contentRangeExposed: true,
  }
}
