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
  /** 块大小,默认 1MB */
  chunkSize?: number
  retryCount?: number
  retryInterval?: number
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

// 与 libmedia 的 AVPlayer 使用同一个 CustomIOLoader 基类,确保 load() 的 instanceof 检查通过
const CustomIOLoaderBase = AVPlayer.IOLoader.CustomIOLoader

export class MemoryCacheIOLoader extends CustomIOLoaderBase {
  private url: string
  private headers: Record<string, string>
  private extName: string
  private prefetchBytes: number
  private maxCacheBytes: number
  private chunkSize: number
  private retryCount: number
  private retryInterval: number

  private totalSize: number | null = null
  private pos = 0
  private epoch = 0
  private stopped = false
  private opened = false

  private chunks = new Map<number, Chunk>()
  private cacheBytes = 0
  private clock = 0

  private fetchTask: FetchTask | null = null
  private netBytes = 0
  private waiters = new Set<() => void>()

  constructor(options: MemoryCacheIOLoaderOptions) {
    super()
    this.url = options.url
    this.headers = options.headers ? { ...options.headers } : {}
    this.extName = options.ext || 'mp4'
    this.prefetchBytes = Math.max(1024 * 1024, options.prefetchBytes ?? PREFETCH_DEFAULT)
    this.maxCacheBytes = Math.max(16 * 1024 * 1024, options.maxCacheBytes ?? MAX_CACHE_DEFAULT)
    this.chunkSize = Math.max(256 * 1024, options.chunkSize ?? CHUNK_DEFAULT)
    this.retryCount = options.retryCount ?? 6
    this.retryInterval = options.retryInterval ?? 500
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

  // ---------- CustomIOLoader 协议 ----------

  async open(): Promise<number> {
    if (this.opened) return 0
    this.opened = true
    try {
      const head = await fetch(this.url, {
        method: 'HEAD',
        headers: this.headers,
        cache: 'no-store',
        mode: 'cors',
      })
      if (head.ok) {
        const len = head.headers.get('content-length')
        const n = len ? Number(len) : 0
        if (Number.isFinite(n) && n > 0) {
          this.totalSize = n
          return 0
        }
      }
      // 某些反代不支持 HEAD:退化为 0-1 字节 Range,优先读 Content-Range
      const probe = await fetch(this.url, {
        method: 'GET',
        headers: { ...this.headers, Range: 'bytes=0-1' },
        cache: 'no-store',
        mode: 'cors',
      })
      if (probe.ok) {
        const cr = probe.headers.get('content-range') || ''
        const m = /\/(\d+)\s*$/.exec(cr)
        const n = m ? Number(m[1]) : 0
        try { await probe.body?.cancel() } catch { /* ignore */ }
        if (Number.isFinite(n) && n > 0) {
          this.totalSize = n
          return 0
        }
        // 仍拿不到总长度时按未知大小处理,后续根据实际返回字节判断 EOF
        this.totalSize = null
        return 0
      }
      return -2
    } catch {
      return -2
    }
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
    let p = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0
    if (this.totalSize != null) p = Math.min(p, this.totalSize)
    this.pos = p
    this.epoch += 1
    this.cancelFetch()
    this.wake()
    return 0
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.epoch += 1
    this.cancelFetch()
    this.chunks.clear()
    this.cacheBytes = 0
    this.wake()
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
    const limit = task.end + 1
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
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        if (res.status === 200 && task.start !== 0) throw new Error('server does not support Range')
        if (!res.body) throw new Error('empty response body')
        reader = res.body.getReader()
        task.reader = reader
        let offset = task.start
        for (;;) {
          const { value, done } = await reader.read()
          if (task.aborted || this.stopped || this.epoch !== task.epoch) {
            try { await reader.cancel() } catch { /* ignore */ }
            return
          }
          if (done) break
          if (!value || value.length === 0) continue
          const remain = limit - offset
          if (remain <= 0) break
          const take = Math.min(value.length, remain)
          this.writeCache(offset, take === value.length ? value : value.subarray(0, take))
          this.netBytes += take
          offset += take
          if (offset >= limit) {
            try { await reader.cancel() } catch { /* ignore */ }
            break
          }
        }
        if (task.aborted || this.stopped || this.epoch !== task.epoch) return
        if (offset < limit) {
          // 服务端提前结束(常见于请求范围超出文件尾)
          if (this.totalSize == null) this.totalSize = offset
          task.end = Math.min(task.end, offset - 1)
        }
        task.done = true
        this.wake()
        return
      } catch (e) {
        if (task.aborted || this.stopped || this.epoch !== task.epoch) return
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
