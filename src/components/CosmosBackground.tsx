import { useEffect, useRef } from 'react'

/**
 * 银河 + 星点 + 流星动画背景(设计稿「Emby Cinema Pro · 银河毛玻璃」同款)。
 * 固定铺满视口,位于所有内容之下;播放页由不透明播放层盖住。
 */
export default function CosmosBackground() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const off = document.createElement('canvas')
    const octx = off.getContext('2d', { willReadFrequently: true })
    if (!octx) return

    let W = 0
    let H = 0
    let raf = 0
    let stars: Array<{ x: number; y: number; r: number; p: number }> = []
    let meteors: Array<{ x: number; y: number; vx: number; vy: number; len: number; w: number; rgb: string }> = []

    const randn = () => {
      let u = 0
      let v = 0
      while (!u) u = Math.random()
      while (!v) v = Math.random()
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(6.283 * v)
    }

    const buildGalaxy = () => {
      off.width = W
      off.height = H
      const g = octx.createLinearGradient(0, 0, W, H)
      g.addColorStop(0, '#020410')
      g.addColorStop(0.5, '#060b22')
      g.addColorStop(1, '#040614')
      octx.fillStyle = g
      octx.fillRect(0, 0, W, H)

      octx.save()
      octx.translate(W * 0.5, H * 0.48)
      octx.rotate(-0.46)
      const len = Math.hypot(W, H) * 1.25
      const blobs = [
        { x: -len * 0.12, y: 0, r: Math.max(W, H) * 0.46, c: 'rgba(99,102,241,0.22)' },
        { x: len * 0.04, y: -12, r: Math.max(W, H) * 0.38, c: 'rgba(192,132,252,0.20)' },
        { x: -len * 0.24, y: 20, r: Math.max(W, H) * 0.34, c: 'rgba(56,189,248,0.18)' },
        { x: -len * 0.02, y: 4, r: Math.max(W, H) * 0.24, c: 'rgba(253,224,71,0.14)' },
      ]
      for (const n of blobs) {
        const ng = octx.createRadialGradient(n.x, n.y, 0, n.x, n.y, n.r)
        ng.addColorStop(0, n.c)
        ng.addColorStop(1, 'rgba(0,0,0,0)')
        octx.fillStyle = ng
        octx.beginPath()
        octx.arc(n.x, n.y, n.r, 0, Math.PI * 2)
        octx.fill()
      }
      const count = W < 720 ? 1400 : 2600
      const cols = ['#fff', '#e0f2fe', '#c4b5fd', '#fde68a', '#bae6fd']
      for (let i = 0; i < count; i++) {
        const x = (Math.random() - 0.5) * len
        const y = randn() * Math.min(W, H) * 0.16
        octx.globalAlpha = Math.min(
          1,
          (Math.random() * 0.65 + 0.25) * Math.exp(-(y * y) / Math.pow(Math.min(W, H) * 0.24, 2)),
        )
        octx.fillStyle = cols[Math.floor(Math.random() * cols.length)]
        octx.beginPath()
        octx.arc(x, y, Math.random() < 0.06 ? 1.8 : Math.random() * 1.1 + 0.35, 0, Math.PI * 2)
        octx.fill()
      }
      octx.restore()
    }

    // Edge/Chromium 在同时存在播放器画布等 GPU 压力下,可能回收不在 DOM 里的
    // 离屏银河画布的 backing store(内容变全透明)。此时 drawImage(off) 无法清屏,
    // 流星会逐帧叠加成满屏斜线。这里显式 clearRect + 定期探测离屏画布并重建。
    const ensureGalaxy = () => {
      if (W <= 0 || H <= 0) return
      try {
        const px = octx.getImageData(Math.max(0, W - 2), Math.max(0, H - 2), 1, 1).data
        if (px[3] === 0) buildGalaxy()
      } catch {
        buildGalaxy()
      }
    }

    const mkMeteor = (rnd: boolean) => {
      const a = ((30 + Math.random() * 10) * Math.PI) / 180
      const spd = 6 + Math.random() * 4.5
      return {
        x: rnd ? Math.random() * W * 1.2 : W * (0.2 + Math.random() * 0.95),
        y: rnd ? Math.random() * H : -60 - Math.random() * 140,
        vx: -Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        len: 130 + Math.random() * 140,
        w: 1.5 + Math.random(),
        rgb: Math.random() < 0.5 ? '186,230,253' : '216,180,254',
      }
    }

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      W = window.innerWidth
      H = window.innerHeight
      canvas.width = W * dpr
      canvas.height = H * dpr
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      buildGalaxy()
      stars = Array.from({ length: W < 720 ? 70 : 120 }, () => ({
        x: Math.random() * W,
        y: Math.random() * H,
        r: 0.7 + Math.random() * 1.2,
        p: Math.random() * 6.28,
      }))
      meteors = Array.from({ length: W < 720 ? 7 : 11 }, () => mkMeteor(true))
    }

    let lastGalaxyCheck = 0
    const loop = () => {
      const now = performance.now()
      if (now - lastGalaxyCheck > 1500) {
        lastGalaxyCheck = now
        ensureGalaxy()
      }
      // 显式清屏:即使离屏银河画布被浏览器丢弃,也不会让流星逐帧叠加
      ctx.clearRect(0, 0, W, H)
      ctx.drawImage(off, 0, 0, W, H)
      for (const s of stars) {
        s.p += 0.014
        ctx.fillStyle = `rgba(240,249,255,${0.4 + 0.6 * Math.sin(s.p)})`
        ctx.beginPath()
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2)
        ctx.fill()
      }
      for (let i = 0; i < meteors.length; i++) {
        const m = meteors[i]
        m.x += m.vx
        m.y += m.vy
        const mag = Math.hypot(m.vx, m.vy)
        const tx = m.x - (m.vx / mag) * m.len
        const ty = m.y - (m.vy / mag) * m.len
        const lg = ctx.createLinearGradient(m.x, m.y, tx, ty)
        lg.addColorStop(0, 'rgba(255,255,255,0.95)')
        lg.addColorStop(0.25, `rgba(${m.rgb},0.75)`)
        lg.addColorStop(1, 'rgba(255,255,255,0)')
        ctx.strokeStyle = lg
        ctx.lineWidth = m.w
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(m.x, m.y)
        ctx.lineTo(tx, ty)
        ctx.stroke()
        if (m.x < -m.len || m.y > H + m.len) meteors[i] = mkMeteor(false)
      }
      raf = requestAnimationFrame(loop)
    }

    resize()
    raf = requestAnimationFrame(loop)
    window.addEventListener('resize', resize)
    const onLost = (e: Event) => e.preventDefault()
    const onMainRestored = () => resize()
    const onOffRestored = () => buildGalaxy()
    const onVis = () => { if (document.visibilityState === 'visible') ensureGalaxy() }
    canvas.addEventListener('contextlost', onLost)
    off.addEventListener('contextlost', onLost)
    canvas.addEventListener('contextrestored', onMainRestored)
    off.addEventListener('contextrestored', onOffRestored)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', resize)
      canvas.removeEventListener('contextlost', onLost)
      off.removeEventListener('contextlost', onLost)
      canvas.removeEventListener('contextrestored', onMainRestored)
      off.removeEventListener('contextrestored', onOffRestored)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  return <canvas ref={canvasRef} id="cosmos-canvas" aria-hidden="true" />
}
