/**
 * 字幕字体加载:读取 public/fonts/fonts.json,把字体注册为 document FontFace,
 * 供 libmedia 的 DOM 字幕渲染按 ASS 字体名匹配;缺失时由浏览器本机字体兜底。
 */

export interface FontEntry {
  family: string
  url: string
  default?: boolean
}

export interface FontManifest {
  fallback?: string
  fonts: FontEntry[]
}

// base='' 或 '/player/',fonts.json 里的绝对路径(/fonts/..)要挂到部署子路径下
const BASE_URL = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : import.meta.env.BASE_URL + '/'
const resolveUrl = (u: string) => (u.startsWith('/') ? BASE_URL.replace(/\/$/, '') + u : u)

export async function loadFontManifest(): Promise<FontManifest> {
  try {
    const res = await fetch(`${BASE_URL}fonts/fonts.json`)
    if (!res.ok) return { fonts: [] }
    const data = await res.json()
    const fonts: FontEntry[] = Array.isArray(data?.fonts) ? data.fonts : []
    return { fallback: data?.fallback, fonts: fonts.filter((f) => f.family && f.url) }
  } catch {
    return { fonts: [] }
  }
}

/** 字体 URL 去重注册 */
const registered = new Set<string>()

/**
 * 把 fonts.json 里的字体注册为 document FontFace(libmedia 的 DOM 字幕渲染
 * 走 CSS 字体匹配,注册后 ASS 里的字体名才能命中)。幂等,可重复调用。
 */
export async function registerFontFaces(): Promise<void> {
  const manifest = await loadFontManifest()
  await Promise.all(
    manifest.fonts.map(
      (f) =>
        new Promise<void>((resolve) => {
          const url = resolveUrl(f.url)
          if (registered.has(url)) return resolve()
          try {
            const face = new FontFace(f.family, `url(${url})`, { display: 'swap' })
            face
              .load()
              .then((loaded) => {
                document.fonts.add(loaded)
                registered.add(url)
                resolve()
              })
              .catch(() => resolve())
          } catch {
            resolve()
          }
        }),
    ),
  )
}
