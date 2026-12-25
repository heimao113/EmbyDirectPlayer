/**
 * 纯客户端 Blu-ray PGS (HDMV Presentation Graphic Stream / PGSSUB, codecId=94214) 解码与渲染器。
 *
 * 特点：
 * - 零服务器负载、零转码、零外部依赖；
 * - 直接消费 libmedia 解封装出的原始 PGS AVPacket（也兼容带 "PG" 头部的 .sup 段）；
 * - 支持 PDS 调色板 (limited-range BT.709 / BT.601 YCbCrA → RGBA)、
 *   ODS RLE 解压（单包与分片重组）、PCS 组合与裁剪、Epoch 状态管理、END 提交；
 * - 按播放时间精确同步渲染到 <canvas> overlay，仅在画面变化时重绘。
 */

const SEG_PDS = 0x14
const SEG_ODS = 0x15
const SEG_PCS = 0x16
const SEG_WDS = 0x17
const SEG_END = 0x80

interface PgsCompositionObject {
  objectId: number
  windowId: number
  cropped: boolean
  x: number
  y: number
  cropX: number
  cropY: number
  cropW: number
  cropH: number
}

interface PgsPcsState {
  width: number
  height: number
  compositionState: number
  paletteUpdateOnly: boolean
  paletteId: number
  objects: PgsCompositionObject[]
}

interface PgsRawObject {
  width: number
  height: number
  expectedLen: number
  chunks: Uint8Array[]
  receivedLen: number
}

export interface PgsRenderedItem {
  x: number
  y: number
  width: number
  height: number
  canvas: HTMLCanvasElement
}

export interface PgsDisplaySet {
  id: number
  ptsMs: number
  clear: boolean
  screenWidth: number
  screenHeight: number
  items: PgsRenderedItem[]
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0
}

function readU16(buf: Uint8Array, off: number): number {
  return (buf[off] << 8) | buf[off + 1]
}

function readU24(buf: Uint8Array, off: number): number {
  return (buf[off] << 16) | (buf[off + 1] << 8) | buf[off + 2]
}

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1 && chunks[0].length === total) return chunks[0]
  const out = new Uint8Array(total)
  let pos = 0
  for (const c of chunks) {
    const n = Math.min(c.length, total - pos)
    if (n <= 0) break
    out.set(c.subarray(0, n), pos)
    pos += n
  }
  return out
}

/** 解码 PGS 调色板为 256 * 4 的 RGBA 查找表 */
function parsePalette(payload: Uint8Array, isHd: boolean): { id: number; rgba: Uint8ClampedArray } | null {
  if (payload.length < 2) return null
  const id = payload[0]
  // payload[1] = version
  const rgba = new Uint8ClampedArray(256 * 4)
  for (let off = 2; off + 5 <= payload.length; off += 5) {
    const idx = payload[off]
    const yRaw = payload[off + 1]
    const crRaw = payload[off + 2]
    const cbRaw = payload[off + 3]
    const a = payload[off + 4]

    // Blu-ray PGS 为 limited-range YCbCr (Y: 16..235)
    const y = (yRaw - 16) * 1.164383
    const cr = crRaw - 128
    const cb = cbRaw - 128

    let r: number
    let g: number
    let b: number
    if (isHd) {
      // BT.709
      r = y + 1.792741 * cr
      g = y - 0.213249 * cb - 0.532909 * cr
      b = y + 2.112402 * cb
    } else {
      // BT.601
      r = y + 1.596027 * cr
      g = y - 0.391762 * cb - 0.812968 * cr
      b = y + 2.017232 * cb
    }

    const p = idx * 4
    rgba[p] = clamp255(Math.round(r))
    rgba[p + 1] = clamp255(Math.round(g))
    rgba[p + 2] = clamp255(Math.round(b))
    rgba[p + 3] = a
  }
  return { id, rgba }
}

/** RLE 解码 PGS 对象像素为独立 Canvas */
function decodeObjectToCanvas(
  obj: PgsRawObject,
  palette: Uint8ClampedArray,
  crop?: { x: number; y: number; w: number; h: number },
): HTMLCanvasElement | null {
  const w = obj.width
  const h = obj.height
  if (w <= 0 || h <= 0 || w > 4096 || h > 4096) return null
  if (obj.receivedLen === 0) return null

  const rle = concatChunks(obj.chunks, obj.receivedLen)
  const totalPixels = w * h
  const out = new Uint8ClampedArray(totalPixels * 4)

  let src = 0
  let x = 0
  let y = 0
  const len = rle.length

  while (src < len && y < h) {
    const b1 = rle[src++]
    if (b1 !== 0) {
      if (x < w) {
        const dst = (y * w + x) * 4
        const pal = b1 * 4
        out[dst] = palette[pal]
        out[dst + 1] = palette[pal + 1]
        out[dst + 2] = palette[pal + 2]
        out[dst + 3] = palette[pal + 3]
        x++
      }
      continue
    }

    if (src >= len) break
    const b2 = rle[src++]
    if (b2 === 0) {
      // 行结束
      x = 0
      y++
      continue
    }

    const mode = b2 & 0xc0
    let run = 0
    let colorIdx = 0
    if (mode === 0x00) {
      run = b2 & 0x3f
      colorIdx = 0
    } else if (mode === 0x40) {
      if (src >= len) break
      run = ((b2 & 0x3f) << 8) | rle[src++]
      colorIdx = 0
    } else if (mode === 0x80) {
      if (src >= len) break
      run = b2 & 0x3f
      colorIdx = rle[src++]
    } else {
      if (src + 1 >= len) break
      run = ((b2 & 0x3f) << 8) | rle[src++]
      colorIdx = rle[src++]
    }

    if (colorIdx === 0) {
      x += run
      if (x > w) x = w
    } else {
      const pal = colorIdx * 4
      const r = palette[pal]
      const g = palette[pal + 1]
      const b = palette[pal + 2]
      const a = palette[pal + 3]
      const endX = Math.min(w, x + run)
      let dst = (y * w + x) * 4
      for (let i = x; i < endX; i++) {
        out[dst] = r
        out[dst + 1] = g
        out[dst + 2] = b
        out[dst + 3] = a
        dst += 4
      }
      x = endX
    }
  }

  const fullCanvas = document.createElement('canvas')
  fullCanvas.width = w
  fullCanvas.height = h
  const ctx = fullCanvas.getContext('2d')
  if (!ctx) return null
  ctx.putImageData(new ImageData(out, w, h), 0, 0)

  if (!crop || crop.w <= 0 || crop.h <= 0) return fullCanvas
  const cx = Math.max(0, Math.min(w - 1, crop.x))
  const cy = Math.max(0, Math.min(h - 1, crop.y))
  const cw = Math.max(1, Math.min(w - cx, crop.w))
  const ch = Math.max(1, Math.min(h - cy, crop.h))
  const cropped = document.createElement('canvas')
  cropped.width = cw
  cropped.height = ch
  const cctx = cropped.getContext('2d')
  if (!cctx) return fullCanvas
  cctx.drawImage(fullCanvas, cx, cy, cw, ch, 0, 0, cw, ch)
  return cropped
}

export class PgsDecoder {
  private palettes = new Map<number, Uint8ClampedArray>()
  private objects = new Map<number, PgsRawObject>()
  private pcs: PgsPcsState | null = null
  private pendingPtsMs = 0
  private nextId = 1
  private displaySets: PgsDisplaySet[] = []
  private lastScreenWidth = 1920
  private lastScreenHeight = 1080
  private maxDisplaySets = 96

  /** seek 时重置未完成的段拼接状态，保留已解码 DisplaySet 供回退/附近 seek 秒出字幕 */
  reset(): void {
    this.palettes.clear()
    this.objects.clear()
    this.pcs = null
  }

  /** 切换字幕轨或销毁播放器时彻底清空所有缓存与画布 */
  clearAll(): void {
    this.palettes.clear()
    this.objects.clear()
    this.pcs = null
    this.displaySets = []
  }

  /** 喂入一个原始 PGS AVPacket（MKV 裸段序列，或带 "PG" 头部的 .sup 段） */
  feedPacket(data: Uint8Array, ptsMs: number): PgsDisplaySet | null {
    if (!data || data.length < 3) return null
    let off = 0
    let emitted: PgsDisplaySet | null = null

    while (off + 3 <= data.length) {
      let pktPts = ptsMs
      // 兼容标准 .sup 包装："PG" + 4字节PTS(90kHz) + 4字节DTS(90kHz)
      if (
        off + 13 <= data.length &&
        data[off] === 0x50 &&
        data[off + 1] === 0x47
      ) {
        const pts90k =
          ((data[off + 2] << 24) >>> 0) +
          (data[off + 3] << 16) +
          (data[off + 4] << 8) +
          data[off + 5]
        pktPts = pts90k / 90
        off += 10
      }

      if (off + 3 > data.length) break
      const segType = data[off]
      const segLen = readU16(data, off + 1)
      off += 3
      if (off + segLen > data.length) break
      const payload = data.subarray(off, off + segLen)
      off += segLen

      this.pendingPtsMs = pktPts
      const ds = this.handleSegment(segType, payload, pktPts)
      if (ds) emitted = ds
    }

    return emitted
  }

  private handleSegment(segType: number, payload: Uint8Array, ptsMs: number): PgsDisplaySet | null {
    switch (segType) {
      case SEG_PCS:
        this.handlePcs(payload)
        return null
      case SEG_WDS:
        return null
      case SEG_PDS: {
        const isHd = this.lastScreenWidth >= 1280 || this.lastScreenHeight > 576
        const pal = parsePalette(payload, isHd)
        if (pal) this.palettes.set(pal.id, pal.rgba)
        return null
      }
      case SEG_ODS:
        this.handleOds(payload)
        return null
      case SEG_END:
        return this.commitDisplaySet(ptsMs)
      default:
        return null
    }
  }

  private handlePcs(payload: Uint8Array): void {
    if (payload.length < 11) return
    const width = readU16(payload, 0)
    const height = readU16(payload, 2)
    // payload[4] = frameRate
    // payload[5..6] = compositionNumber
    const compositionState = payload[7]
    const paletteUpdateOnly = payload[8] === 0x80
    const paletteId = payload[9]
    const objectCount = payload[10]

    if (width > 0 && height > 0) {
      this.lastScreenWidth = width
      this.lastScreenHeight = height
    }

    // Epoch Start (0x80)：重置调色板和对象缓存
    if (compositionState === 0x80) {
      this.palettes.clear()
      this.objects.clear()
    }

    const objects: PgsCompositionObject[] = []
    let off = 11
    for (let i = 0; i < objectCount; i++) {
      if (off + 8 > payload.length) break
      const objectId = readU16(payload, off)
      const windowId = payload[off + 2]
      const croppedFlag = payload[off + 3]
      const x = readU16(payload, off + 4)
      const y = readU16(payload, off + 6)
      off += 8

      const cropped = (croppedFlag & 0x40) !== 0
      let cropX = 0
      let cropY = 0
      let cropW = 0
      let cropH = 0
      if (cropped) {
        if (off + 8 > payload.length) break
        cropX = readU16(payload, off)
        cropY = readU16(payload, off + 2)
        cropW = readU16(payload, off + 4)
        cropH = readU16(payload, off + 6)
        off += 8
      }

      objects.push({ objectId, windowId, cropped, x, y, cropX, cropY, cropW, cropH })
    }

    this.pcs = {
      width: width || this.lastScreenWidth,
      height: height || this.lastScreenHeight,
      compositionState,
      paletteUpdateOnly,
      paletteId,
      objects,
    }
  }

  private handleOds(payload: Uint8Array): void {
    if (payload.length < 4) return
    const objectId = readU16(payload, 0)
    // payload[2] = version
    const seqFlag = payload[3]
    const isFirst = (seqFlag & 0x80) !== 0

    if (isFirst) {
      if (payload.length < 11) return
      const dataLen = readU24(payload, 4)
      const width = readU16(payload, 7)
      const height = readU16(payload, 9)
      const fragment = payload.subarray(11).slice()
      this.objects.set(objectId, {
        width,
        height,
        expectedLen: Math.max(0, dataLen - 4),
        chunks: [fragment],
        receivedLen: fragment.length,
      })
    } else {
      const existing = this.objects.get(objectId)
      if (!existing) return
      const fragment = payload.subarray(4).slice()
      existing.chunks.push(fragment)
      existing.receivedLen += fragment.length
    }
  }

  private commitDisplaySet(ptsMs: number): PgsDisplaySet | null {
    const pcs = this.pcs
    if (!pcs) return null

    const effectivePts = Number.isFinite(ptsMs) ? ptsMs : this.pendingPtsMs
    let ds: PgsDisplaySet

    if (pcs.objects.length === 0) {
      ds = {
        id: this.nextId++,
        ptsMs: effectivePts,
        clear: true,
        screenWidth: pcs.width,
        screenHeight: pcs.height,
        items: [],
      }
    } else {
      const palette = this.palettes.get(pcs.paletteId)
      if (!palette) return null
      const items: PgsRenderedItem[] = []
      for (const comp of pcs.objects) {
        const raw = this.objects.get(comp.objectId)
        if (!raw) continue
        const canvas = decodeObjectToCanvas(
          raw,
          palette,
          comp.cropped
            ? { x: comp.cropX, y: comp.cropY, w: comp.cropW, h: comp.cropH }
            : undefined,
        )
        if (!canvas) continue
        items.push({
          x: comp.x,
          y: comp.y,
          width: canvas.width,
          height: canvas.height,
          canvas,
        })
      }
      ds = {
        id: this.nextId++,
        ptsMs: effectivePts,
        clear: items.length === 0,
        screenWidth: pcs.width,
        screenHeight: pcs.height,
        items,
      }
    }

    // 保持按 ptsMs 升序插入
    if (this.displaySets.length === 0 || effectivePts >= this.displaySets[this.displaySets.length - 1].ptsMs) {
      this.displaySets.push(ds)
    } else {
      let lo = 0
      let hi = this.displaySets.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (this.displaySets[mid].ptsMs <= effectivePts) lo = mid + 1
        else hi = mid
      }
      this.displaySets.splice(lo, 0, ds)
    }

    if (this.displaySets.length > this.maxDisplaySets) {
      this.displaySets.splice(0, this.displaySets.length - this.maxDisplaySets)
    }

    this.pcs = null
    return ds
  }

  /** 获取当前播放时刻应显示的 DisplaySet（防跨大跳转残留过期帧，保留历史帧支持秒回退） */
  getActiveDisplaySet(currentTimeMs: number): PgsDisplaySet | null {
    const list = this.displaySets
    if (list.length === 0) return null

    // 二分查找最后一个 ptsMs <= currentTimeMs 的条目
    let lo = 0
    let hi = list.length - 1
    let idx = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (list[mid].ptsMs <= currentTimeMs) {
        idx = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }

    if (idx < 0) return null
    const ds = list[idx]
    if (ds.clear) return null
    // 大跳转后防止把很久之前的旧字幕一直挂在屏幕上(常规对白很少超过 12s 不变)
    if (currentTimeMs - ds.ptsMs > 12000) return null
    return ds
  }

  get queueSize(): number {
    return this.displaySets.length
  }
}

/** 将 PgsDisplaySet 等比 letterbox 对齐绘制到 overlay canvas，支持用户字号缩放 */
export function renderPgsToCanvas(
  canvas: HTMLCanvasElement,
  ds: PgsDisplaySet | null,
  containerWidth: number,
  containerHeight: number,
  videoWidth: number,
  videoHeight: number,
  sizeScale = 1,
): void {
  const cw = Math.max(1, Math.round(containerWidth))
  const ch = Math.max(1, Math.round(containerHeight))
  // HiDPI/高分屏:按 devicePixelRatio 提高 Canvas 像素密度,避免字幕放大发虚;
  // 限制最大像素数(约 4K 级别)防止 4K@2x 等场景显存/内存暴涨。
  const rawDpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1
  let dpr = Math.min(2, Math.max(1, rawDpr))
  const maxPixels = 8_400_000
  if (cw * ch * dpr * dpr > maxPixels) {
    dpr = Math.max(1, Math.sqrt(maxPixels / (cw * ch)))
  }
  const pw = Math.max(1, Math.round(cw * dpr))
  const ph = Math.max(1, Math.round(ch * dpr))
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw
    canvas.height = ph
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cw, ch)
  if (!ds || ds.clear || ds.items.length === 0) return

  const refW = videoWidth > 0 ? videoWidth : ds.screenWidth
  const refH = videoHeight > 0 ? videoHeight : ds.screenHeight
  const fitScale = Math.min(cw / refW, ch / refH)
  const drawW = refW * fitScale
  const drawH = refH * fitScale
  const offsetX = (cw - drawW) / 2
  const offsetY = (ch - drawH) / 2

  const sx = drawW / (ds.screenWidth || refW)
  const sy = drawH / (ds.screenHeight || refH)
  const scale = Number.isFinite(sizeScale) && sizeScale > 0.5 && sizeScale <= 1.5 ? sizeScale : 1

  ctx.imageSmoothingEnabled = true
  for (const item of ds.items) {
    const baseW = item.width * sx
    const baseH = item.height * sy
    const baseX = offsetX + item.x * sx
    const baseY = offsetY + item.y * sy
    if (scale === 1) {
      ctx.drawImage(item.canvas, baseX, baseY, baseW, baseH)
    } else {
      // 以字幕块水平居中、底边对齐(上半屏字幕顶边对齐)做缩放，避免缩放后跑出画面外
      const w = baseW * scale
      const h = baseH * scale
      const isTop = baseY + baseH / 2 < offsetY + drawH * 0.45
      const x = Math.max(offsetX, Math.min(offsetX + drawW - w, baseX - (w - baseW) / 2))
      const y = isTop
        ? Math.max(offsetY, baseY)
        : Math.max(offsetY, Math.min(offsetY + drawH - h, baseY + baseH - h))
      ctx.drawImage(item.canvas, x, y, w, h)
    }
  }
}
