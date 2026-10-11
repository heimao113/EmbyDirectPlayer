// 构建前把 brand-local/(gitignored)覆盖到 public/brand/,实现私有品牌注入
import { cpSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
const local = 'brand-local'
if (existsSync(local)) {
  cpSync(local, 'public/brand', { recursive: true })
  console.log('[brand] 已用 brand-local/ 覆盖默认品牌:', readdirSync(local).join(', '))
}
