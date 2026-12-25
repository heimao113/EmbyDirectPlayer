/**
 * libmedia 1.3.1 补丁(dev/build 前自动执行):
 *
 * 1) 573.avplayer.js Matroska 解析器:
 *    - 大于 20MB 的二进制子元素(如剧场版 MKV 内嵌的 20.63MB 字体附件)本来只把
 *      data 置为 null,却没有跳过对应字节,后续会把字体二进制当 EBML 解析导致
 *      readHeader 抛异常;同时 analyzeStreams 对 data=null 的附件还会访问
 *      t.data.data 触发 TypeError,表现为 `open stream failed, ret: -2097152`。
 *      这里在 data 超限时正确 skip 掉该元素内容,并在创建附件流时跳过无数据的附件。
 *    - Matroska cues seek 找到第一个 time > target 的 cue 后取前一条,但没有先
 *      过滤该 cue 是否包含目标轨道;遇到只含音轨/字幕轨的 cue 会跳过前一条视频
 *      关键帧、错误落到下一条更靠后的视频关键帧(表现为快退 10 秒只退 1~5 秒,
 *      甚至跳到目标之后)。改为按目标轨道挑选 target 之前最近的关键帧。
 *
 * 2) avplayer.js 音频 seek 同步:
 *    AudioRenderThread.syncSeekTime 会等待 videoPacketQueueLength 停止变化
 *    (libmedia 用它判断 video sync 完成),但队列在 seek 后会按 preLoadTime
 *    持续填充几十秒;配合本项目 preLoadTime=60 时,每次落到目标前关键帧的
 *    seek 都要等整个队列填满(约 4 秒)才结束。改为最多等待 150ms 即继续,
 *    避免快退/快进长时间卡住。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const esm = path.join(root, 'node_modules/@libmedia/avplayer/dist/esm')

const jobs = [
  {
    file: path.join(esm, '573.avplayer.js'),
    label: 'Matroska parser + cues seek',
    rules: [
      [
        'case 8:n={pos:e.ioReader.getPos(),size:d,data:d<o?await e.ioReader.readBuffer(Number(BigInt.asIntN(32,d))):null};break;',
        'case 8:n={pos:e.ioReader.getPos(),size:d,data:d<o?await e.ioReader.readBuffer(Number(BigInt.asIntN(32,d))):(await e.ioReader.skip(Number(BigInt.asIntN(32,d))),null)};break;',
      ],
      [
        ',t.data)if(p.xz[t.mime]){',
        ',t.data&&t.data.data)if(p.xz[t.mime]){',
      ],
      [
        'const e=t.privData;for(let t=0;t<this.context.cues.entry.length;t++)if((this.context.cues.entry[t].time||BigInt(0))*BigInt(0|this.context.info.timestampScale)/BigInt(1e3)>n){const a=this.context.cues.entry[Math.max(t-1,0)].pos;if(a.length){const t=a.find((t=>t.track===e.number));if(t){d=t.pos+this.context.segmentStart;break}}}}',
        'const e=t.privData;for(let t=0;t<this.context.cues.entry.length;t++){const c=this.context.cues.entry[t],l=(c.time||BigInt(0))*BigInt(0|this.context.info.timestampScale)/BigInt(1e3),a=c.pos;if(!a.length)continue;const m=a.find((t=>t.track===e.number));if(!m)continue;if(l<=n){d=m.pos+this.context.segmentStart}else{if(d===x.Dh)d=m.pos+this.context.segmentStart;break}}}',
      ],
    ],
  },
  {
    file: path.join(esm, 'avplayer.js'),
    label: 'audio sync wait + subtitle render lifecycle',
    rules: [
      [
        'let a=(0,_.A)(),o=d.f[15](r.stats+120);for(;!s&&i&&d.f[15](r.stats+120)>i;)await new I.A(0),(0,_.A)()-a>200&&o===d.f[15](r.stats+120)&&(s=!0),o!==d.f[15](r.stats+120)&&(o=d.f[15](r.stats+120),a=(0,_.A)());',
        'let a=(0,_.A)();for(;!s&&i&&d.f[15](r.stats+120)>i&&(0,_.A)()-a<150;)await new I.A(0);!s&&i&&d.f[15](r.stats+120)>i&&(s=!0);',
      ],
      // play() 与 loadExternalSubtitle 竞态时会再次 createSubtitleRender,旧渲染器不销毁
      // 会留下两个 .ASS-box / 两个渲染循环(字幕串轨或消失);重建前先销毁旧渲染器
      [
        'this.isMediaStreamMode()||(this.subtitleRender=new((await Promise.all([i.e(384),i.e(630)]).then(i.bind(i,17630))).default)(',
        'this.isMediaStreamMode()||(this.subtitleRender&&(this.subtitleRender.destroy(),this.subtitleRender=null),this.subtitleRender=new((await Promise.all([i.e(384),i.e(630)]).then(i.bind(i,17630))).default)(',
      ],
      // 将 PGS 位图字幕(codecId 94214)加入内核支持列表,配合客户端 PgsDecoder + Canvas overlay 渲染
      [
        '94226,94225,94230,94212,94232,94213,94210]',
        '94226,94225,94230,94212,94232,94213,94210,94214]',
      ],
    ],
  },
  {
    file: path.join(esm, '630.avplayer.js'),
    label: 'PGS bitmap subtitle packet bridge',
    rules: [
      [
        'case 94212:case 94230:this.decoder=new o.A;break;default:return a.r8',
        'case 94212:case 94230:this.decoder=new o.A;break;case 94214:{globalThis.__ewpPgsOpen&&globalThis.__ewpPgsOpen();const pg=s(46564);this.decoder={sendAVPacket:p=>{const fn=globalThis.__ewpPgsPacket;if(fn){const raw=pg.iI(p);fn(raw&&raw.length?raw.slice():new Uint8Array(0),Number(r.f[17](p+8)),Number(r.f[17](p+48)))}return 0},receiveAVFrame:()=>0,flush:()=>{globalThis.__ewpPgsFlush&&globalThis.__ewpPgsFlush();return 0},close:()=>{globalThis.__ewpPgsClose&&globalThis.__ewpPgsClose()}};break}default:return a.r8',
      ],
      [
        'reset(){this.queue.length=0,this.render.clearAll()}',
        'reset(){this.queue.length=0,this.ended=!1,this.render.clearAll(),globalThis.__ewpPgsReset&&globalThis.__ewpPgsReset()}',
      ],
      [
        'close(){this.frame&&(this.frame=void 0)}}}}]);',
        'close(){this.decoder&&this.decoder.close&&this.decoder.close(),this.frame&&(this.frame=void 0)}}}}]);',
      ],
    ],
  },
]

let missed = 0
for (const job of jobs) {
  if (!fs.existsSync(job.file)) {
    console.error(`[patch-libmedia] ${path.basename(job.file)} not found`)
    missed += 1
    continue
  }
  let src = fs.readFileSync(job.file, 'utf8')
  const had = src
  for (const [from, to] of job.rules) {
    if (src.includes(to)) continue
    if (!src.includes(from)) {
      console.error(`[patch-libmedia] ${path.basename(job.file)}: target snippet not found; libmedia version may have changed: ${from.slice(0, 60)}`)
      missed += 1
      continue
    }
    src = src.replace(from, to)
  }
  if (src !== had) {
    fs.writeFileSync(job.file, src)
    console.log(`[patch-libmedia] patched ${path.basename(job.file)} (${job.label})`)
  } else {
    console.log(`[patch-libmedia] ${path.basename(job.file)} already patched (${job.label})`)
  }
}
if (missed > 0) {
  console.error(`[patch-libmedia] ${missed} patch rule(s) failed; aborting so broken libmedia is not built.`)
  process.exit(1)
}
