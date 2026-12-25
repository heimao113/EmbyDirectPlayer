/**
 * 浏览器主线程按需拉流 + 内存分块缓存的自定义 libmedia IOLoader。
 *
 * libmedia 自带的 FetchIOLoader 每次 seek 都会中止旧请求并丢弃缓冲,所以快进/快退后
 * 之前的缓存段会消失、必须重新下载。这个 Loader 把读过的字节按 1MB 分块缓存到主线程内存里:
 * - 命中缓存直接返回,快进/快退到已缓存区间不再走网络;
 * - 未命中时从块边界发起 Range 请求,并继续顺序拉取后续分片;
 * - 超过内存上限按 LRU 淘汰最久未使用的块,避免长电影把页面内存撑爆;
 * - 对外暴露真实网络字节数和缓存区间,供进度条绘制缓存段与速度。
 */
import AVPlayer from '@libmedia/avplayer'
import {
  probeRangeSupport,
  validateRangeResponse,
  type RangeProbeSuccess,
} from './rangeValidation'

export interface CachedByteRange {
  /** 绝对字节偏移(闭区间起点) */
  start: number
  /** 绝对字节偏移(开区间终点) */
  end: number
}

export interface MemoryCacheIOLoaderOptions {
  url: string
  headers?: Record<string, string>
  ext: string
  /** 单次 Range 请求预取多少字节 */
  prefetchBytes?: number
  /** 缓存内存上限(字节) */
  maxCacheBytes?: number
  /** 启动/大跳转后向后预取的历史窗口(字节),让首次快退也能命中缓存 */
  historyBytes?: number
  /** 块大小,默认 1MB */
  chunkSize?: number
  retryCount?: number
  retryInterval?: number
  /** PlayerLite 预探测的 Range 能力结果;传了就跳过 open() 内重复探测 */
  preflight?: RangeProbeSuccess
  /** 非致命提示(如媒体版本变化、历史预取被停用) */
  onNotice?: (message: string) => void
  /** Range 响应校验失败(需要回退内置加载器或明确报错) */
  onRangeError?: (message: string) => void
}

interface Chunk {
  buf: Uint8Array
  /** 从块起点开始已连续填充到的字节数 */
  readyEnd: number
  lastUsed: number
}

interface FetchTask {
  start: number
  end: number
  epoch: number
  controller: AbortController | null
  reader: ReadableStreamDefaultReader<Uint8Array> | null
  done: boolean
  aborted: boolean
  error: unknown
}

type WritableBuffer = { length: number; set: (src: ArrayLike<number>, offset?: number) => void }

const CHUNK_DEFAULT = 1024 * 1024
const PREFETCH_DEFAULT = 8 * 1024 * 1024
const MAX_CACHE_DEFAULT = 192 * 1024 * 1024
const HISTORY_DEFAULT = 24 * 1024 * 1024
const HISTORY_BLOCK = 8 * 1024 * 1024
/** 大跳转后连续读到这么多数据,才认为这是真正的播放位置(避开读末尾 Cues 之类的探测 seek) */
const HISTORY_TRIGGER_READ = 1024 * 1024
/** 重新锚定历史预取的最小跳转距离/最小位置(避免解析器小范围探测频繁重启预取) */
const HISTORY_REANCHOR_JUMP = 8 * 1024 * 1024
const HISTORY_MIN_ANCHOR = 8 * 1024 * 1024

// 与 libmedia 的 AVPlayer 使用同一个 CustomIOLoader 基类,确保 load() 的 instanceof 检查通过
const CustomIOLoaderBase = AVPlayer.IOLoader.CustomIOLoader

export class MemoryCacheIOLoader extends CustomIOLoaderBase {
  private url: string
  private headers: Record<string, string>
  private extName: string
  private prefetchBytes: number
  private maxCacheBytes: number
  private historyBytes: number
  private chunkSize: number
  private retryCount: number
  private retryInterval: number

  private totalSize: number | null = null
  private pos = 0
  private epoch = 0
  private stopped = false
  private opened = false
  private preflight: RangeProbeSuccess | null = null
  private etag = ''
  private lastModified = ''
  private onNotice?: (message: string) => void
  private onRangeError?: (message: string) => void
  private versionChangeCount = 0
  private allowLengthOnly = false

  private chunks = new Map<number, Chunk>()
  private cacheBytes = 0
  private clock = 0

  private fetchTask: FetchTask | null = null
  private historyTask: FetchTask | null = null
  private historyStarted = false
  private historyWindow: { start: number; end: number } | null = null
  private pendingHistoryAnchor: number | null = null
  private pendingHistoryRead = 0
  private preserveOnStop = false
  private netBytes = 0
  private waiters = new Set<() => void>()

  constructor(options: MemoryCacheIOLoaderOptions) {
    super()
    this.url = options.url
    this.headers = options.headers ? { ...options.headers } : {}
    this.extName = options.ext || 'mp4'
    this.prefetchBytes = Math.max(1024 * 1024, options.prefetchBytes ?? PREFETCH_DEFAULT)
    this.maxCacheBytes = Math.max(16 * 1024 * 1024, options.maxCacheBytes ?? MAX_CACHE_DEFAULT)
    this.historyBytes = Math.max(4 * 1024 * 1024, options.historyBytes ?? HISTORY_DEFAULT)
    this.chunkSize = Math.max(256 * 1024, options.chunkSize ?? CHUNK_DEFAULT)
    this.retryCount = options.retryCount ?? 6
    this.retryInterval = options.retryInterval ?? 500
    this.preflight = options.preflight ?? null
    this.etag = options.preflight?.etag ?? ''
    this.lastModified = options.preflight?.lastModified ?? ''
    this.onNotice = options.onNotice
    this.onRangeError = options.onRangeError
    if (options.preflight) {
      this.totalSize = options.preflight.totalSize
      this.allowLengthOnly = !options.preflight.contentRangeExposed
    }
  }

  get ext(): string {
    return this.extName
  }

  get flags(): number {
    // NETWORK(4); SEEKABLE(1) 由 demuxer 针对非直播源自动补上
    return 4
  }

  get name(): string {
    return 'MemoryCacheIOLoader'
  }

  // ---------- 对外统计(供 UI 轮询) ----------

  /** 实际从网络收到的累计字节数(不含缓存命中) */
  getNetBytes(): number {
    return this.netBytes
  }

  getCacheBytes(): number {
    return this.cacheBytes
  }

  getCacheCapacity(): number {
    return this.maxCacheBytes
  }

  /** 当前解封装器读取的文件字节偏移 */
  getCurrentPos(): number {
    return this.pos
  }

  /** 探测或响应头确认的文件总字节数(未知时为 null) */
  getTotalSize(): number | null {
    return this.totalSize
  }

  /** 当前内存中已缓存的所有字节区间(已合并相邻/重叠段) */
  getCachedRanges(): CachedByteRange[] {
    const keys = Array.from(this.chunks.keys()).sort((a, b) => a - b)
    const out: CachedByteRange[] = []
    for (const idx of keys) {
      const c = this.chunks.get(idx)
      if (!c || c.readyEnd <= 0) continue
      const s = idx * this.chunkSize
      const e = s + c.readyEnd
      const last = out[out.length - 1]
      if (last && s <= last.end) {
        if (e > last.end) last.end = e
      } else {
        out.push({ start: s, end: e })
      }
    }
    return out
  }

  /** 是否存在正在从网络拉取数据的主任务或历史预取任务 */
  isFetching(): boolean {
    const m = this.fetchTask
    if (m && !m.done && !m.aborted) return true
    const h = this.historyTask
    if (h && !h.done && !h.aborted) return true
    return false
  }

  // ---------- CustomIOLoader 协议 ----------

  async open(): Promise<number> {
    if (this.opened) return 0
    this.opened = true
    if (this.preflight) {
      this.totalSize = this.preflight.totalSize
      this.etag = this.preflight.etag
      this.lastModified = this.preflight.lastModified
      this.allowLengthOnly = !this.preflight.contentRangeExposed
      return 0
    }
    const probe = await probeRangeSupport(this.url, this.headers)
    if (probe.mode !== 'cache') {
      const msg = probe.mode === 'error'
        ? `无法读取媒体流: ${probe.reason}`
        : `服务器 Range 响应不规范,无法建立内存缓存: ${probe.reason}`
      this.onRangeError?.(msg)
      return -2
    }
    this.totalSize = probe.totalSize
    this.etag = probe.etag
    this.lastModified = probe.lastModified
    this.allowLengthOnly = !probe.contentRangeExposed
    return 0
  }

  async size(): Promise<bigint> {
    return this.totalSize != null ? BigInt(this.totalSize) : BigInt(0)
  }

  async read(buffer: WritableBuffer, _options?: unknown): Promise<number> {
    if (this.stopped) return -2
    const myEpoch = this.epoch
    let written = 0

    while (written < buffer.length) {
      if (this.stopped) return -2
      if (this.epoch !== myEpoch) return -2
      if (this.totalSize != null && this.pos >= this.totalSize) {
        return written > 0 ? written : -1048576
      }

      const copied = this.copyAvailable(this.pos, buffer, written, buffer.length - written)
      if (copied > 0) {
        this.pos += copied
        written += copied
        this.noteReadProgress(copied)
        continue
      }

      let task = this.fetchTask
      if (!task || task.done || this.pos < task.start || this.pos > task.end) {
        this.startFetchFor(this.pos)
        task = this.fetchTask
      }
      if (!task) {
        return written > 0 ? written : -1048576
      }
      if (task.error) {
        return written > 0 ? written : -2
      }

      await this.waitChange()
      if (this.stopped) return -2
      if (this.epoch !== myEpoch) return -2
      if (task.error && this.fetchTask === task) {
        return written > 0 ? written : -2
      }
      if (task.done && this.fetchTask === task && !this.hasDataAt(this.pos)) {
        if (this.totalSize == null) {
          this.totalSize = this.pos
          return written > 0 ? written : -1048576
        }
        return written > 0 ? written : -2
      }
    }
    return written
  }

  async write(_buffer: WritableBuffer): Promise<number> {
    return -9
  }

  async seek(pos: bigint | number, _options?: unknown): Promise<number> {
    const n = Number(pos)
    const prev = this.pos
    let p = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0
    if (this.totalSize != null) p = Math.min(p, this.totalSize)
    this.pos = p
    // 每次真正的大跳转都允许重新锚定历史预取(不再是一次性):
    // - 跳转目标已离开当前预取窗口 → 取消旧后台任务,等新位置连续读出数据后围绕新位置向后预取;
    // - 解析器在正式播放前的探测 seek(如 MKV 尾部 Cues)→ 只要后续位置变化就替换候选锚点,
    //   避免把探测位置当成播放位置;连续读出 HISTORY_TRIGGER_READ 后才真正触发。
    if (this.totalSize != null) {
      const win = this.historyWindow
      const inWindow = Boolean(win && p >= win.start && p <= win.end)
      if (this.historyStarted && !inWindow) {
        this.cancelHistory()
        this.historyStarted = false
        this.historyWindow = null
      }
      const jump = Math.abs(p - prev)
      const hadPending = this.pendingHistoryAnchor != null
      if (p <= HISTORY_MIN_ANCHOR) {
        this.pendingHistoryAnchor = null
        this.pendingHistoryRead = 0
      } else if (!this.historyStarted && !inWindow && (hadPending || jump > HISTORY_REANCHOR_JUMP)) {
        this.pendingHistoryAnchor = p
        this.pendingHistoryRead = 0
      }
    }
    this.epoch += 1
    this.cancelFetch()
    this.wake()
    return 0
  }

  /** 看门狗 reload 前调用:让下一次 stop() 保留已缓存分块,避免恢复播放时缓存全部丢失 */
  preserveCacheForReload(): void {
    this.preserveOnStop = true
  }

  /** 若 player.stop() 未实际触发 loader.stop(),清掉保留标记以免卸载时泄漏缓存 */
  cancelReloadPreservation(): void {
    this.preserveOnStop = false
  }

  /** 看门狗 stop() 之后、重新 player.load(loader) 之前调用:复位读取状态但保留分块缓存 */
  reviveForReload(): void {
    this.preserveOnStop = false
    this.stopped = false
    this.pos = 0
    this.epoch += 1
    this.cancelFetch()
    this.cancelHistory()
    this.historyStarted = false
    this.historyWindow = null
    this.pendingHistoryAnchor = null
    this.pendingHistoryRead = 0
    this.wake()
  }

  async stop(): Promise<void> {
    const preserve = this.preserveOnStop
    this.preserveOnStop = false
    this.stopped = true
    this.epoch += 1
    this.cancelFetch()
    this.cancelHistory()
    this.historyStarted = false
    this.historyWindow = null
    this.pendingHistoryAnchor = null
    this.pendingHistoryRead = 0
    if (!preserve) {
      this.chunks.clear()
      this.cacheBytes = 0
    }
    this.wake()
  }

  /** 连续读取累计达到阈值后,围绕候选锚点做一次后台向后历史预取 */
  private noteReadProgress(n: number): void {
    if (this.historyStarted || this.pendingHistoryAnchor == null) return
    this.pendingHistoryRead += n
    if (this.pendingHistoryRead >= HISTORY_TRIGGER_READ) {
      const anchor = this.pendingHistoryAnchor
      this.pendingHistoryAnchor = null
      this.pendingHistoryRead = 0
      this.startHistoryPrefetch(anchor)
    }
  }

  // ---------- 内部:缓存 ----------

  private hasDataAt(pos: number): boolean {
    const idx = Math.floor(pos / this.chunkSize)
    const c = this.chunks.get(idx)
    if (!c) return false
    return pos - idx * this.chunkSize < c.readyEnd
  }

  private copyAvailable(pos: number, dest: WritableBuffer, destOffset: number, max: number): number {
    let copied = 0
    while (copied < max) {
      if (this.totalSize != null && pos >= this.totalSize) break
      const idx = Math.floor(pos / this.chunkSize)
      const cs = idx * this.chunkSize
      const c = this.chunks.get(idx)
      if (!c) break
      const off = pos - cs
      if (off >= c.readyEnd) break
      const n = Math.min(max - copied, c.readyEnd - off)
      dest.set(c.buf.subarray(off, off + n), destOffset + copied)
      c.lastUsed = ++this.clock
      copied += n
      pos += n
      if (off + n < c.buf.length) break
    }
    return copied
  }

  private writeCache(offset: number, data: Uint8Array): void {
    let o = offset
    let i = 0
    while (i < data.length) {
      const idx = Math.floor(o / this.chunkSize)
      const cs = idx * this.chunkSize
      let c = this.chunks.get(idx)
      if (!c) {
        const cap = this.totalSize != null
          ? Math.max(1, Math.min(this.chunkSize, this.totalSize - cs))
          : this.chunkSize
        c = { buf: new Uint8Array(cap), readyEnd: 0, lastUsed: ++this.clock }
        this.chunks.set(idx, c)
      }
      const inOff = o - cs
      if (inOff >= c.buf.length) break
      const n = Math.min(data.length - i, c.buf.length - inOff)
      const prev = c.readyEnd
      c.buf.set(data.subarray(i, i + n), inOff)
      if (inOff + n > c.readyEnd) c.readyEnd = Math.min(c.buf.length, inOff + n)
      if (c.readyEnd > prev) this.cacheBytes += c.readyEnd - prev
      c.lastUsed = ++this.clock
      o += n
      i += n
    }
    this.evictIfNeeded()
    this.wake()
  }

  private evictIfNeeded(): void {
    if (this.cacheBytes <= this.maxCacheBytes) return
    const protectedIdx = new Set<number>()
    const t = this.fetchTask
    if (t && !t.done && !t.aborted) {
      const from = Math.floor(t.start / this.chunkSize)
      const to = Math.floor(t.end / this.chunkSize)
      for (let idx = from; idx <= to; idx++) protectedIdx.add(idx)
    }
    const h = this.historyTask
    if (h && !h.done && !h.aborted) {
      const from = Math.floor(h.start / this.chunkSize)
      const to = Math.floor(h.end / this.chunkSize)
      for (let idx = from; idx <= to; idx++) protectedIdx.add(idx)
    }
    if (this.totalSize != null && this.pos < this.totalSize) {
      protectedIdx.add(Math.floor(this.pos / this.chunkSize))
    }
    const candidates = Array.from(this.chunks.entries())
      .filter(([idx, c]) => c.readyEnd > 0 && !protectedIdx.has(idx))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)
    for (const [idx, c] of candidates) {
      if (this.cacheBytes <= this.maxCacheBytes) break
      this.chunks.delete(idx)
      this.cacheBytes -= c.readyEnd
    }
  }

  // ---------- 内部:网络 ----------

  private clearCachedData(): void {
    this.chunks.clear()
    this.cacheBytes = 0
  }

  /**
   * ETag / Last-Modified / 总长度变化:清空旧缓存并更新版本标识,禁止新旧版本字节混合。
   * - source='main'   : 当前主 fetch 响应已是新版本,继续读取;
   * - source='history': 历史预取发现版本变化,取消当前主 fetch(由 read() 重新按新版本拉取)并停用本次历史预取。
   */
  private handleVersionChange(
    totalSize: number,
    etag: string,
    lastModified: string,
    source: 'main' | 'history',
  ): void {
    this.clearCachedData()
    if (totalSize > 0) this.totalSize = totalSize
    if (etag) this.etag = etag
    if (lastModified) this.lastModified = lastModified
    this.versionChangeCount += 1
    this.cancelHistory()
    this.historyStarted = false
    this.historyWindow = null
    this.pendingHistoryAnchor = null
    this.pendingHistoryRead = 0
    if (source === 'history') this.cancelFetch()
    const msg = '检测到媒体文件版本发生变化,已清空旧缓存并按最新版本重新读取。'
    console.warn('[cache-io]', msg, { totalSize, etag, lastModified, source })
    this.onNotice?.(msg)
    this.wake()
  }

  private rangeValidationError(message: string, fallback: boolean): Error & { fallback?: boolean } {
    const err = new Error(message) as Error & { fallback?: boolean }
    err.fallback = fallback
    return err
  }

  private cancelFetch(): void {
    const t = this.fetchTask
    if (!t) return
    t.aborted = true
    try { t.controller?.abort() } catch { /* ignore */ }
    try {
      const p = t.reader?.cancel()
      if (p && typeof p.catch === 'function') void p.catch(() => {})
    } catch { /* ignore */ }
    this.fetchTask = null
  }

  private startFetchFor(pos: number): void {
    this.cancelFetch()
    if (this.stopped) return
    const start = Math.floor(pos / this.chunkSize) * this.chunkSize
    const limit = this.totalSize != null
      ? Math.min(this.totalSize, start + this.prefetchBytes)
      : start + this.prefetchBytes
    if (limit <= start) return
    const task: FetchTask = {
      start,
      end: limit - 1,
      epoch: this.epoch,
      controller: null,
      reader: null,
      done: false,
      aborted: false,
      error: null,
    }
    this.fetchTask = task
    void this.runFetch(task)
  }

  private async runFetch(task: FetchTask): Promise<void> {
    let attempt = 0
    while (!task.aborted && !this.stopped && this.epoch === task.epoch) {
      if (attempt > 0) {
        await this.delay(Math.min(4000, this.retryInterval * attempt))
        if (task.aborted || this.stopped || this.epoch !== task.epoch) return
      }
      const controller = new AbortController()
      task.controller = controller
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
      try {
        const res = await fetch(this.url, {
          method: 'GET',
          headers: { ...this.headers, Range: `bytes=${task.start}-${task.end}` },
          signal: controller.signal,
          cache: 'no-store',
          mode: 'cors',
        })
        const validation = validateRangeResponse(
          {
            status: res.status,
            contentRange: res.headers.get('content-range'),
            contentLength: res.headers.get('content-length'),
            etag: res.headers.get('etag'),
            lastModified: res.headers.get('last-modified'),
          },
          {
            expectedStart: task.start,
            expectedEnd: task.end,
            totalSize: this.totalSize,
            etag: this.etag,
            lastModified: this.lastModified,
            allowLengthOnly: this.allowLengthOnly,
          },
        )
        if (!validation.ok) {
          try { await res.body?.cancel() } catch { /* ignore */ }
          throw this.rangeValidationError(`Range 响应校验失败: ${validation.reason}`, validation.fallback)
        }
        if (validation.versionChanged) {
          this.handleVersionChange(validation.totalSize, validation.etag, validation.lastModified, 'main')
          if (this.totalSize != null && task.start >= this.totalSize) {
            throw this.rangeValidationError('媒体文件版本变化后目标范围超出新文件长度', true)
          }
        }
        if (!res.body) {
          throw this.rangeValidationError('Range 响应缺少响应体', true)
        }
        reader = res.body.getReader()
        task.reader = reader
        const start = validation.range.start
        const expectedEnd = validation.range.end
        const expectedBytes = validation.expectedBytes
        let offset = start
        let received = 0
        for (;;) {
          const { value, done } = await reader.read()
          if (task.aborted || this.stopped || this.epoch !== task.epoch) {
            try { await reader.cancel() } catch { /* ignore */ }
            return
          }
          if (done) break
          if (!value || value.length === 0) continue
          const remain = expectedBytes - received
          if (remain <= 0) break
          const take = Math.min(value.length, remain)
          this.writeCache(offset, take === value.length ? value : value.subarray(0, take))
          this.netBytes += take
          offset += take
          received += take
          if (received >= expectedBytes) {
            try { await reader.cancel() } catch { /* ignore */ }
            break
          }
        }
        if (task.aborted || this.stopped || this.epoch !== task.epoch) return
        if (received !== expectedBytes || offset !== start + expectedBytes) {
          throw this.rangeValidationError(
            `Range 响应体长度不一致(期望 ${expectedBytes} 字节, 实际 ${received} 字节)`,
            true,
          )
        }
        // 部分反代可能返回比请求更短但合法的 206 范围:接受并使用实际返回范围,
        // 后续 read() 会从新位置发起下一段 Range 请求。
        task.end = Math.min(task.end, expectedEnd)
        task.done = true
        this.wake()
        return
      } catch (e) {
        if (task.aborted || this.stopped || this.epoch !== task.epoch) return
        const fallbackable = Boolean((e as { fallback?: boolean })?.fallback)
        if (fallbackable) {
          this.clearCachedData()
          task.error = e
          task.done = true
          this.wake()
          const msg = e instanceof Error ? e.message : String(e)
          console.warn('[cache-io] fatal range validation error', msg)
          this.onRangeError?.(msg)
          return
        }
        attempt += 1
        if (attempt > this.retryCount) {
          task.error = e
          task.done = true
          this.wake()
          return
        }
      } finally {
        try { reader?.releaseLock?.() } catch { /* ignore */ }
        if (task.reader === reader) task.reader = null
      }
    }
  }

  // ---------- 历史预取:从锚点向前(时间轴后方)按块倒序拉取 ----------

  private startHistoryPrefetch(anchor: number): void {
    if (this.stopped || this.historyStarted || this.historyTask) return
    const total = this.totalSize
    if (total == null) return
    const end = Math.min(total, Math.max(0, anchor))
    const start = Math.max(0, Math.floor(Math.max(0, end - this.historyBytes) / this.chunkSize) * this.chunkSize)
    if (end - start < 2 * 1024 * 1024) return
    // 已经缓存了大部分窗口时无需重复下载(例如从 0 起播后的顺序缓存)
    let covered = 0
    for (const r of this.getCachedRanges()) {
      const s = Math.max(start, r.start)
      const e = Math.min(end, r.end)
      if (e > s) covered += e - s
    }
    if (end - start - covered < 2 * 1024 * 1024) return
    this.historyStarted = true
    this.historyWindow = { start, end }
    const task: FetchTask = {
      start,
      end: end - 1,
      epoch: this.epoch,
      controller: null,
      reader: null,
      done: false,
      aborted: false,
      error: null,
    }
    this.historyTask = task
    void this.runHistoryFetch(task)
  }

  private async runHistoryFetch(task: FetchTask): Promise<void> {
    let endExclusive = task.end + 1
    while (!task.aborted && !this.stopped && endExclusive > task.start) {
      // 主播放流正在从网络拉取数据时让路，避免弱网/跨境反代下后台历史预取与主拉流争抢带宽
      while (
        !task.aborted &&
        !this.stopped &&
        this.fetchTask &&
        !this.fetchTask.done &&
        !this.fetchTask.aborted
      ) {
        await this.delay(250)
      }
      if (task.aborted || this.stopped) return
      const blockStart = Math.max(
        task.start,
        Math.floor(Math.max(task.start, endExclusive - HISTORY_BLOCK) / this.chunkSize) * this.chunkSize,
      )
      const from = Math.min(blockStart, endExclusive - 1)
      const to = endExclusive - 1
      let attempt = 0
      let ok = false
      let fatal = false
      while (!task.aborted && !this.stopped) {
        if (attempt > 0) {
          await this.delay(Math.min(4000, this.retryInterval * attempt))
          if (task.aborted || this.stopped) return
        }
        const controller = new AbortController()
        task.controller = controller
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
        try {
          const res = await fetch(this.url, {
            method: 'GET',
            headers: { ...this.headers, Range: `bytes=${from}-${to}` },
            signal: controller.signal,
            cache: 'no-store',
            mode: 'cors',
          })
          const validation = validateRangeResponse(
            {
              status: res.status,
              contentRange: res.headers.get('content-range'),
              contentLength: res.headers.get('content-length'),
              etag: res.headers.get('etag'),
              lastModified: res.headers.get('last-modified'),
            },
            {
              expectedStart: from,
              expectedEnd: to,
              totalSize: this.totalSize,
              etag: this.etag,
              lastModified: this.lastModified,
              allowLengthOnly: this.allowLengthOnly,
            },
          )
          if (!validation.ok) {
            try { await res.body?.cancel() } catch { /* ignore */ }
            throw this.rangeValidationError(`历史预取 Range 校验失败: ${validation.reason}`, validation.fallback)
          }
          if (validation.range.end !== to) {
            try { await res.body?.cancel() } catch { /* ignore */ }
            throw this.rangeValidationError(
              `历史预取返回范围不完整(期望到 ${to}, 实际到 ${validation.range.end})`,
              true,
            )
          }
          if (validation.versionChanged) {
            this.handleVersionChange(validation.totalSize, validation.etag, validation.lastModified, 'history')
            try { await res.body?.cancel() } catch { /* ignore */ }
            return
          }
          if (!res.body) throw this.rangeValidationError('历史预取响应缺少响应体', true)
          reader = res.body.getReader()
          task.reader = reader
          const expectedBytes = validation.expectedBytes
          let offset = from
          let received = 0
          for (;;) {
            const { value, done } = await reader.read()
            if (task.aborted || this.stopped) {
              try { await reader.cancel() } catch { /* ignore */ }
              return
            }
            if (done) break
            if (!value || value.length === 0) continue
            const remain = expectedBytes - received
            if (remain <= 0) break
            const take = Math.min(value.length, remain)
            this.writeCache(offset, take === value.length ? value : value.subarray(0, take))
            this.netBytes += take
            offset += take
            received += take
            if (received >= expectedBytes) {
              try { await reader.cancel() } catch { /* ignore */ }
              break
            }
          }
          if (task.aborted || this.stopped) return
          if (received !== expectedBytes) {
            throw this.rangeValidationError(
              `历史预取响应体长度不一致(期望 ${expectedBytes} 字节, 实际 ${received} 字节)`,
              true,
            )
          }
          ok = true
          break
        } catch (e) {
          if (task.aborted || this.stopped) return
          const fallbackable = Boolean((e as { fallback?: boolean })?.fallback)
          if (fallbackable) {
            const msg = e instanceof Error ? e.message : String(e)
            console.warn('[cache-io] history prefetch disabled:', msg)
            this.onNotice?.(`历史预取已停用: ${msg}`)
            fatal = true
            break
          }
          attempt += 1
          if (attempt > this.retryCount) {
            fatal = true
            break
          }
        } finally {
          try { reader?.releaseLock?.() } catch { /* ignore */ }
          if (task.reader === reader) task.reader = null
        }
      }
      if (!ok || fatal) break
      endExclusive = from
    }
    task.done = true
    task.controller = null
    task.reader = null
    if (this.historyTask === task) this.historyTask = null
  }

  private cancelHistory(): void {
    const t = this.historyTask
    if (!t) return
    t.aborted = true
    try { t.controller?.abort() } catch { /* ignore */ }
    try {
      const p = t.reader?.cancel()
      if (p && typeof p.catch === 'function') void p.catch(() => {})
    } catch { /* ignore */ }
    this.historyTask = null
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = window.setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  private wake(): void {
    if (this.waiters.size === 0) return
    const list = Array.from(this.waiters)
    this.waiters.clear()
    for (const fn of list) {
      try { fn() } catch { /* ignore */ }
    }
  }

  private waitChange(): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = window.setTimeout(done, 200)
      this.waiters.add(done)
    })
  }
}

/** 按设备内存选择缓存预算:桌面 192MB,低内存/移动端 96MB(避免标签页内存冲上 1GB) */
export function pickMemoryCacheBudget(): number {
  try {
    const dm = Number((navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 0)
    if (dm > 0 && dm <= 4) return 96 * 1024 * 1024
    if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches) return 96 * 1024 * 1024
  } catch { /* ignore */ }
  return 192 * 1024 * 1024
}
