/**
 * 移动端触摸手势层(B 站/ArtPlayer 交互规范,仅响应 pointerType==='touch'):
 * - 单击画面:唤出/收起控制栏
 * - 双击左 40%:快退 10s(连按累加);双击右 40%:快进 10s;双击中间:播放/暂停
 * - 长按 480ms:临时 2× 倍速,松手恢复(带 2× 角标)
 * - 左半屏竖拖:亮度(黑色遮罩模拟);右半屏竖拖:音量(HUD 显示)
 * - 横向拖动:全屏宽度映射进度的精细 scrub,松手提交(带时间 HUD)
 */

const LONGPRESS_MS = 480
const TAP_MS = 260
const MOVE_TOLERANCE = 12
const TEMP_RATE = 3

export interface MobileGestureHandlers {
  onSingleTap: () => void
  onBrightness: (visibleOpacity: number) => void
  onDoubleTap: (zone: 'l' | 'r' | 'c') => void
  onLongPressStart: () => void
  onLongPressEnd: () => void
  onVolume: (v: number) => void
  onScrubPreview: (deltaSec: number) => void
  onScrubCommit: (deltaSec: number) => void
  getVolume: () => number
}

export function attachMobileGestures(surface: HTMLElement, h: MobileGestureHandlers) {
  if (!surface) return () => {}
  const cleanups = []

  // HUD 容器(亮度遮罩/音量/亮度/进度提示)
  const hud = document.createElement('div')
  hud.className = 'mt-hud-layer'
  surface.appendChild(hud)

  const veil = document.createElement('div')
  veil.className = 'mt-brightness'
  hud.appendChild(veil)

  const pill = document.createElement('div')
  pill.className = 'mt-pill'
  hud.appendChild(pill)

  let pillTimer = 0
  let brightTimer = 0
  // 单击等待双击判定的计时器:必须挂在手势层作用域(不能挂在每次抬手即丢弃的 active 上)
  let tapWait = 0
  let tapWaitZone: 'l' | 'r' | 'c' | null = null
  const showPill = (html: string) => {
    pill.innerHTML = html
    pill.style.display = 'flex'
    window.clearTimeout(pillTimer)
    pillTimer = window.setTimeout(() => { pill.style.display = 'none' }, 700)
  }
  const showBright = (v: number) => {
    veil.style.display = 'block'
    veil.style.opacity = String(Math.max(0, Math.min(0.75, v)))
    window.clearTimeout(brightTimer)
    brightTimer = window.setTimeout(() => { veil.style.display = 'none' }, 650)
  }

  // 手势状态机
  interface GestureState {
    type: 'down' | 'longpress' | 'dragV-bright' | 'dragV-vol' | 'dragX' | 'dragH'
    x: number; y: number; w: number; h: number
    startT: number
    moved: boolean
    longFired: boolean
    lpTimer?: number
    zone: 'l' | 'r' | 'c'
    baseVolume: number
    baseBright: number
    startY: number
    scrubSec?: number
  }
  let active: GestureState | null = null

    const localPoint = (e: PointerEvent) => {
    const r = surface.getBoundingClientRect()
    const w = surface.clientWidth || r.width
    const h = surface.clientHeight || r.height
    // CSS 模拟横屏(rotate(90deg))时，boundingRect 的宽/高与元素自身坐标系旋转了 90°
    const rotated = Boolean(surface.closest('.ui-force-landscape'))
    if (rotated && r.width > 0 && r.height > 0) {
      const rx = e.clientX - r.left
      const ry = e.clientY - r.top
      // 顺时针旋转 90° 后：元素内部 x = ry，元素内部 y = r.width - rx
      return { x: ry, y: r.width - rx, w, h }
    }
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height }
  }

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return
    // 防止点击控制栏或按钮时误触发画布手势
    if ((e.target as HTMLElement | null)?.closest('.ui-controls, .ui-top, .gx-center-controls, .ui-menu')) return
    const p = localPoint(e)
    active = {
      type: 'down',
      x: p.x, y: p.y, w: p.w, h: p.h,
      startY: p.y,
      startT: Date.now(),
      moved: false,
      longFired: false,
      zone: p.x < p.w * 0.4 ? 'l' : p.x > p.w * 0.6 ? 'r' : 'c',
      baseVolume: h.getVolume(),
      baseBright: 0,
    }
    // 长按 2×:480ms 内未移动即触发,触发后移动取消
    active.lpTimer = window.setTimeout(() => {
      if (!active || active.moved) return
      active.longFired = true
      active.type = 'longpress'
      h.onLongPressStart()
      showPill(`<b style="font-size:16px">${TEMP_RATE}×</b>`)
    }, LONGPRESS_MS)
  }

  const onPointerMove = (e: PointerEvent) => {
    if (!active) return
    const p = localPoint(e)
    const dx = p.x - active.x, dy = p.y - active.y
    if (!active.moved && Math.hypot(dx, dy) > MOVE_TOLERANCE) {
      active.moved = true
      // 第二次按下后开始拖动:取消第一次单击的待判定,避免拖动过程中误触发单击
      if (tapWait) { window.clearTimeout(tapWait); tapWait = 0; tapWaitZone = null }
      if (active.lpTimer) { window.clearTimeout(active.lpTimer); active.lpTimer = 0 }
      if (active.longFired) { h.onLongPressEnd(); active = null; return }
      // 起手即判定拖动类型:横向 scrub / 左半亮度 / 右半音量
      active.type = active.y > p.h * 0.72 ? 'dragH' : (active.zone === 'l' ? 'dragV-bright' : active.zone === 'r' ? 'dragV-vol' : 'dragX')
      active.startY = p.y
    }
    if (active.type === 'dragV-bright' || active.type === 'dragV-vol') {
      const d = (active.startY - p.y) / (p.h * 0.5)
      if (active.type === 'dragV-bright') {
        active.baseBright = Math.max(0, Math.min(0.75, active.baseBright + d * 0.02))
        showBright(active.baseBright)
        h.onBrightness(1 - active.baseBright)
      } else {
        const v = Math.max(0, Math.min(1, active.baseVolume + d * 0.02))
        h.onVolume(v)
        showPill(`${Math.round(v * 100)}%`)
      }
      active.startY = p.y
      active.moved = true
    } else if (active.type === 'dragX') {
      active.scrubSec = (dx / (p.w * 0.85)) * 90
      h.onScrubPreview(active.scrubSec)
      showPill(`${active.scrubSec >= 0 ? '快进' : '快退'} ${Math.abs(Math.round(active.scrubSec))}s`)
    }
  }

  const onPointerUp = (e: PointerEvent) => {
    if (!active) return
    const a = active
    active = null
    if (a.lpTimer) window.clearTimeout(a.lpTimer)
    if (a.longFired) { h.onLongPressEnd(); return }
    const dt = Date.now() - a.startT
    if (a.moved) {
      if (a.type === 'dragX') h.onScrubCommit(a.scrubSec ?? 0)
      return
    }
    if (dt > TAP_MS + 120) return // 超时不算 tap
    // tap:等待第二次点击判定双击
    const p = localPoint(e)
    const zone = p.x < p.w * 0.4 ? 'l' : p.x > p.w * 0.6 ? 'r' : 'c'
    if (tapWait) {
      window.clearTimeout(tapWait)
      tapWait = 0
      tapWaitZone = null
      h.onDoubleTap(zone)
      return
    }
    tapWaitZone = zone
    tapWait = window.setTimeout(() => {
      tapWait = 0
      tapWaitZone = null
      h.onSingleTap()
    }, TAP_MS)
  }

  surface.addEventListener('pointerdown', onPointerDown)
  surface.addEventListener('pointermove', onPointerMove)
  surface.addEventListener('pointerup', onPointerUp)
  surface.addEventListener('pointercancel', () => { active = null })

  // 屏蔽浏览器长按菜单/选择
  const noCtx = (e: Event) => e.preventDefault()
  surface.addEventListener('contextmenu', noCtx)

  return () => {
    surface.removeEventListener('pointerdown', onPointerDown)
    surface.removeEventListener('pointermove', onPointerMove)
    surface.removeEventListener('pointerup', onPointerUp)
    surface.removeEventListener('contextmenu', noCtx)
    window.clearTimeout(pillTimer)
    window.clearTimeout(brightTimer)
    window.clearTimeout(tapWait)
    hud.remove()
  }
}
