/**
 * 播放器 seek 状态机(从 PlayerLite 抽取,行为与既有实现保持一致)。
 *
 * 负责:
 * - 串行化 libmedia.seek 调用,禁止在 LOADING/PLAYING/SEEKING/CHANGING 期间并发调用;
 * - 连续拖动/连点快进快退时合并请求,只保留最新目标并逐个执行;
 * - 维护 UI 锁定目标(seekLock)与 seek 完成时间,供进度条/续播校验判断;
 * - 换源/卸载时通过 generation 令牌使旧异步流程失效。
 */
import type AVPlayer from '@libmedia/avplayer'

export interface SeekControllerHost {
  getPlayer(): AVPlayer | null
  getDuration(): number
  isReloading(): boolean
  /** 用户主动 seek 时取消续播补 seek 定时器 */
  clearResumeVerify(): void
  /** seek 请求提交/等待期间:UI 立即显示目标时间 */
  onTargetPreview(targetSec: number): void
  /** seek 执行完成后重置缓存进度统计基线 */
  onBufferBase(sec: number): void
  /** seek 队列清空且内核退出 SEEKING 后,用真实 currentTime 校正 UI(无效则传 null) */
  onSettled(actualSec: number | null): void
  now?(): number
}

export interface SeekLock {
  target: number
  until: number
}

interface TimerApi {
  clearTimeout(id: number): void
  setTimeout(fn: () => void, ms: number): number
}

const defaultTimer = (): TimerApi => ({
  clearTimeout: (id) => window.clearTimeout(id),
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
})

export class SeekController {
  private host: SeekControllerHost
  private timer: TimerApi
  private gen = 0
  private runId = 0
  private lock: SeekLock | null = null
  private seeking = false
  private running = false
  private queued: number | null = null
  private coalesceAt = 0
  private coalesceTimer: number | undefined
  private lastDoneAt = 0

  constructor(host: SeekControllerHost, timer: TimerApi = defaultTimer()) {
    this.host = host
    this.timer = timer
  }

  private now(): number {
    return this.host.now ? this.host.now() : Date.now()
  }

  /** 换源/重新 load 前复位;递增 generation 使旧的异步等待立即失效 */
  resetForLoad(): void {
    this.gen += 1
    this.seeking = false
    this.running = false
    this.queued = null
    if (this.coalesceTimer !== undefined) {
      this.timer.clearTimeout(this.coalesceTimer)
      this.coalesceTimer = undefined
    }
    this.coalesceAt = 0
    this.lock = null
  }

  /** 卸载时取消在途流程与合并定时器 */
  cancel(): void {
    this.gen += 1
    this.runId += 1
    this.running = false
    this.seeking = false
    this.queued = null
    this.lock = null
    if (this.coalesceTimer !== undefined) {
      this.timer.clearTimeout(this.coalesceTimer)
      this.coalesceTimer = undefined
    }
    this.coalesceAt = 0
  }

  getLock(): SeekLock | null {
    return this.lock
  }

  getLockTarget(): number | null {
    return this.lock ? this.lock.target : null
  }

  hasLock(): boolean {
    return this.lock !== null
  }

  markSeekDone(): void {
    this.lastDoneAt = this.now()
  }

  sinceLastSeekDone(): number {
    return this.now() - this.lastDoneAt
  }

  /** 续播兜底补 seek 时设置短暂的 UI 锁定 */
  setExternalLock(target: number, ttlMs: number): void {
    this.lock = { target, until: this.now() + ttlMs }
  }

  /**
   * onTime 轮询使用:仅当 libmedia 仍处于 SEEKING 或本地 seek 队列未结束且未超时才锁 UI;
   * 否则清掉过期锁并返回 null。
   */
  resolveUiLock(nowMs: number, playerStatus: number): SeekLock | null {
    const lock = this.lock
    if (!lock) return null
    if ((this.seeking || playerStatus === 9) && nowMs <= lock.until) return lock
    this.lock = null
    return null
  }

  commit(targetSec: number): void {
    this.host.clearResumeVerify()
    const d = this.host.getDuration()
    const target = Math.max(0, Math.min(targetSec, d || targetSec))
    this.lock = { target, until: this.now() + 20000 }
    this.seeking = true
    this.queued = target
    this.host.onTargetPreview(target)

    const startQueuedSeek = () => {
      if (this.running) return
      let next = this.queued
      if (next == null) return
      this.queued = null
      const player = this.host.getPlayer()
      if (!player || this.host.isReloading()) {
        this.seeking = false
        this.lock = null
        return
      }
      const gen = this.gen
      const runId = ++this.runId
      this.running = true
      ;(async () => {
        try {
          // 起播 PLAYING(5) / 续播或上次 SEEKING(9) / CHANGING(10) / LOADING(3) 期间直接调用
          // libmedia.seek 会被忽略或造成并发 seek 卡死;先等内核进入可 seek 的稳定状态
          const waitStart = performance.now()
          while (this.gen === gen && this.host.getPlayer() === player) {
            const st = Number(player.getStatus?.() ?? 0)
            if (st !== 3 && st !== 5 && st !== 9 && st !== 10) break
            if (performance.now() - waitStart > 12000) break
            await new Promise<void>((r) => this.timer.setTimeout(() => r(), 50))
          }
          if (this.gen !== gen || this.host.getPlayer() !== player) {
            if (this.runId === runId) this.running = false
            return
          }
          // 等待期间又有点击时,直接跳到最新目标
          if (this.queued != null) {
            next = this.queued
            this.queued = null
          }
          this.markSeekDone()
          await player.seek(BigInt(Math.round(next * 1000)))
          // 等 libmedia 真正退出 SEEKING 后再执行队列里的目标;并发调用 seek 会导致竞态
          const started = performance.now()
          while (
            this.gen === gen &&
            this.host.getPlayer() === player &&
            Number(player.getStatus?.() ?? 0) === 9 &&
            performance.now() - started < 8000
          ) {
            await new Promise<void>((r) => this.timer.setTimeout(() => r(), 50))
          }
        } catch { /* 忽略,用户可重试 */ }
        if (this.gen !== gen || this.host.getPlayer() !== player) {
          if (this.runId === runId) this.running = false
          return
        }
        this.host.onBufferBase(next)
        this.running = false
        if (this.queued != null) {
          startQueuedSeek()
          return
        }
        this.seeking = false
        this.lock = null
        const actual = Number(player.currentTime ?? 0) / 1000
        this.host.onSettled(Number.isFinite(actual) && actual >= 0 ? actual : null)
      })()
    }

    const now = this.now()
    if (now - this.coalesceAt < 350) {
      this.coalesceAt = now
      if (this.coalesceTimer !== undefined) this.timer.clearTimeout(this.coalesceTimer)
      this.coalesceTimer = this.timer.setTimeout(() => {
        this.coalesceAt = this.now()
        this.coalesceTimer = undefined
        startQueuedSeek()
      }, 300)
      return
    }
    this.coalesceAt = now
    startQueuedSeek()
  }

  /** 快进/快退:seek 尚未完成时以已请求目标为基准,支持连续操作 */
  seekBy(deltaSec: number, actualSec: number): void {
    const base = this.lock?.target ?? actualSec
    const d = this.host.getDuration()
    this.commit(Math.max(0, Math.min(d || 1e9, base + deltaSec)))
  }
}
