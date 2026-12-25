/**
 * 字幕轨本地渲染能力与严格选择校验。
 *
 * 背景:libmedia 1.3.1 的字幕渲染器只支持文本字幕(ASS/SSA/SRT/WebVTT 等)，
 * 不支持 PGS/DVDSUB/DVBSUB 等位图字幕；且 AVPlayer.selectSubtitle() 在尚无
 * selectedSubtitleStream / subtitleRender 时会静默失败(只打印日志并返回 undefined)。
 * 因此必须按实际内核状态确认选择结果，不能把“调用过 selectSubtitle”当作成功。
 */

export function normalizeSubtitleCodec(codec?: string): string {
  return (codec ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
}

/** Emby/FFmpeg 位图字幕编码(PGS/DVD/DVB/VobSub 等)，当前内核无本地解码器 */
export function isBitmapSubtitleCodec(codec?: string): boolean {
  const c = normalizeSubtitleCodec(codec)
  if (!c) return false
  if (c === 'sup') return true
  return (
    c.includes('pgs') ||
    c.includes('dvdsub') ||
    c.includes('vobsub') ||
    c.includes('dvbsub')
  )
}

export interface SubtitlePlayerLike {
  selectSubtitle?: (id: number) => Promise<void> | void
  getSelectedSubtitleStreamId?: () => number
  selectedSubtitleStream?: unknown
  subtitleRender?: unknown
  isCodecIdSupported?: (codecId: number, codecType: number) => boolean
}

export interface SelectSubtitleResult {
  ok: boolean
  selectedId: number
  reason?: string
}

/** 内核是否具备该字幕 codecId 的本地渲染能力(mediaType=3 字幕) */
export function isSubtitleCodecSupportedByKernel(
  player: SubtitlePlayerLike | null | undefined,
  codecId: unknown,
): boolean {
  const id = Number(codecId)
  if (!player || !Number.isFinite(id) || id <= 0) return false
  try {
    return player.isCodecIdSupported?.(id, 3) === true
  } catch {
    return false
  }
}

/**
 * 选择字幕轨并校验内核真实结果。
 * - 渲染器未初始化时直接返回失败(避免调用必然失败的 selectSubtitle 刷错误日志);
 * - 调用后必须 getSelectedSubtitleStreamId() === targetId 才算成功。
 */
export async function selectSubtitleChecked(
  player: SubtitlePlayerLike | null | undefined,
  targetId: number,
): Promise<SelectSubtitleResult> {
  const current = (() => {
    try { return Number(player?.getSelectedSubtitleStreamId?.() ?? -1) } catch { return -1 }
  })()
  if (!player || !player.selectSubtitle) {
    return { ok: false, selectedId: current, reason: '播放器不支持 selectSubtitle' }
  }
  if (!Number.isFinite(targetId) || targetId < 0) {
    return { ok: false, selectedId: current, reason: `非法字幕流 id: ${targetId}` }
  }
  if (current === targetId && player.subtitleRender) {
    return { ok: true, selectedId: current }
  }
  if (!player.selectedSubtitleStream || !player.subtitleRender) {
    return {
      ok: false,
      selectedId: current,
      reason: '字幕渲染器未初始化(当前内核不支持该字幕编码，或尚无可用文本字幕轨)',
    }
  }
  try {
    await player.selectSubtitle(targetId)
  } catch (e) {
    return {
      ok: false,
      selectedId: (() => {
        try { return Number(player.getSelectedSubtitleStreamId?.() ?? -1) } catch { return -1 }
      })(),
      reason: `selectSubtitle 异常: ${String((e as Error)?.message ?? e)}`,
    }
  }
  let selectedId = -1
  try { selectedId = Number(player.getSelectedSubtitleStreamId?.() ?? -1) } catch { selectedId = -1 }
  if (selectedId === targetId) return { ok: true, selectedId }
  return {
    ok: false,
    selectedId,
    reason: `内核未切换到目标字幕流(期望 ${targetId}，实际 ${selectedId})`,
  }
}
