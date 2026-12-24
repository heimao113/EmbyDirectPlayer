/**
 * libmedia 把 Demux/IO/Audio/VideoRender 等 worker 线程缓存在 AVPlayer 静态属性里复用,
 * 单个 player.destroy() 只会注销任务,不会终止这些 worker 和它们占用的 WASM 堆;
 * 所以离开播放页后内存要等很久才回收。
 *
 * 这里在最后一个 AVPlayer 销毁后主动终止这些共享线程并清空静态 ready Promise,
 * 下次播放时 libmedia 会按原有逻辑重新创建线程池。
 */
import AVPlayer from '@libmedia/avplayer'

type ThreadLike = {
  $worker?: { terminate?: () => void } | null
  $ipc?: { destroy?: () => void } | null
  $channel?: { port1?: { close?: () => void }; port2?: { close?: () => void } } | null
}

const THREAD_KEYS = [
  'IODemuxProxy',
  'DemuxerThread',
  'IOThread',
  'AudioDecoderThread',
  'AudioRenderThread',
  'VideoRenderThread',
  'MSEThread',
  'AudioPipelineProxy',
  'MSEPipelineProxy',
]

const READY_KEYS = [
  'DemuxThreadReady',
  'AudioThreadReady',
  'VideoThreadReady',
  'MSEThreadReady',
]

/** 销毁当前 player;若已无存活实例,顺带终止 libmedia 的静态共享 worker/WASM 堆 */
export async function destroyPlayerAndRelease(player: unknown): Promise<void> {
  try {
    await (player as { destroy?: () => Promise<void> } | null)?.destroy?.()
  } catch {
    /* ignore */
  }
  const A = AVPlayer as unknown as Record<string, unknown> & { Instances?: unknown[] }
  const instances = Array.isArray(A.Instances) ? A.Instances : []
  if (instances.length > 0) return

  for (const key of THREAD_KEYS) {
    const t = A[key] as ThreadLike | null | undefined
    if (!t) {
      A[key] = null
      continue
    }
    try { t.$worker?.terminate?.() } catch { /* ignore */ }
    try { t.$ipc?.destroy?.() } catch { /* ignore */ }
    try { t.$channel?.port1?.close?.() } catch { /* ignore */ }
    try { t.$channel?.port2?.close?.() } catch { /* ignore */ }
    A[key] = null
  }
  for (const key of READY_KEYS) A[key] = null
}
