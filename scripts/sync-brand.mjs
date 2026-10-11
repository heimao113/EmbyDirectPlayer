// 构建前把 brand-local/(gitignored)覆盖到 public/brand/,实现私有品牌注入
// PNG 会自动包装为同尺寸 SVG(占位符是 SVG、私有素材常是 PNG,统一为 .svg 引用)
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const local = 'brand-local'
if (!existsSync(local)) process.exit(0)

cpSync(local, 'public/brand', { recursive: true })

const pngSize = (file) => {
  const b = readFileSync(file)
  return b.length > 24 ? { w: b.readUInt32BE(16), h: b.readUInt32BE(20) } : { w: 0, h: 0 }
}
const wrapSvg = (file, w, h) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image href="data:image/png;base64,${readFileSync(file).toString('base64')}" width="${w}" height="${h}"/></svg>`

for (const f of readdirSync(local)) {
  // 只有 logo/login-brand 需要 PNG→SVG 包装(favicon.png 直接用同名文件)
  if ((f === 'logo.png' || f === 'login-brand.png') && existsSync(join(local, f))) {
    const svgName = f.replace(/\.png$/, '.svg')
    const { w, h } = pngSize(join(local, f))
    if (w > 0) writeFileSync(join('public/brand', svgName), wrapSvg(join(local, f), w, h))
  }
}
console.log('[brand] 已用 brand-local/ 覆盖默认品牌:', readdirSync(local).join(', '))
