/**
 * libmedia 1.3.1 Matroska 解析器补丁:
 * 大于 20MB 的二进制子元素(如剧场版 MKV 内嵌的 20.63MB 字体附件)本来只把
 * data 置为 null,却没有跳过对应字节,后续会把字体二进制当 EBML 解析导致
 * readHeader 抛异常;同时 analyzeStreams 对 data=null 的附件还会访问
 * t.data.data 触发 TypeError,表现为 `open stream failed, ret: -2097152`。
 * 这里在 data 超限时正确 skip 掉该元素内容,并在创建附件流时跳过无数据的附件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const file = path.join(root, 'node_modules/@libmedia/avplayer/dist/esm/573.avplayer.js')
if (!fs.existsSync(file)) {
  console.warn('[patch-libmedia] 573.avplayer.js not found, skip')
  process.exit(0)
}

const rules = [
  [
    'case 8:n={pos:e.ioReader.getPos(),size:d,data:d<o?await e.ioReader.readBuffer(Number(BigInt.asIntN(32,d))):null};break;',
    'case 8:n={pos:e.ioReader.getPos(),size:d,data:d<o?await e.ioReader.readBuffer(Number(BigInt.asIntN(32,d))):(await e.ioReader.skip(Number(BigInt.asIntN(32,d))),null)};break;',
  ],
  [
    ',t.data)if(p.xz[t.mime]){',
    ',t.data&&t.data.data)if(p.xz[t.mime]){',
  ],
]

let src = fs.readFileSync(file, 'utf8')
const had = src
for (const [from, to] of rules) {
  if (src.includes(to)) continue
  if (!src.includes(from)) {
    console.warn('[patch-libmedia] target snippet not found; libmedia version may have changed:', from.slice(0, 60))
    continue
  }
  src = src.replace(from, to)
}
if (src !== had) {
  fs.writeFileSync(file, src)
  console.log('[patch-libmedia] patched 573.avplayer.js (large Matroska binary element skip + attachment guard)')
} else {
  console.log('[patch-libmedia] 573.avplayer.js already patched')
}
