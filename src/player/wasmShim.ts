/**
 * 无 WebGL 终端的兼容层:
 * @libmedia/avplayer 模块加载时用 `canvas.getContext('webgl')` 判断 wasmPlayerSupported。
 * 无 WebGL 时给探测返回一个占位对象,让 WASM 解码链路可用;真正的视频帧渲染改走
 * AVPlayer 的 MediaStream 容器模式(MediaStreamTrackGenerator + WritableStreamRender),
 * 再通过 `<video srcObject>` 显示,不依赖 WebGL / MSE。
 *
 * 注意:此模块必须在 import '@libmedia/avplayer' 之前执行。
 */
function detectRealWebGL(): boolean {
  try {
    const c = document.createElement('canvas')
    return !!(c.getContext('webgl2') || c.getContext('webgl'))
  } catch {
    return false
  }
}

export const HAS_REAL_WEBGL = detectRealWebGL()

/** 无 WebGL 且浏览器支持 MediaStreamTrackGenerator 时,启用 MediaStream 软渲染兜底 */
export const CAN_STREAM_RENDER = !HAS_REAL_WEBGL &&
  typeof (globalThis as { MediaStreamTrackGenerator?: unknown }).MediaStreamTrackGenerator !== 'undefined'

if (CAN_STREAM_RENDER) {
  const orig = HTMLCanvasElement.prototype.getContext
  const fake = { __libmediaWasmShim: true }
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
    if (type === 'webgl' || type === 'experimental-webgl') return fake as never
    return orig.call(this, type, ...args)
  } as typeof HTMLCanvasElement.prototype.getContext
}
