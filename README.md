# HEIMAO / EmbyDirectPlayer

一个纯前端的 Emby 第三方直连播放器:播放时源文件原样传输(`stream.mkv?Static=true`),
视频解码、字幕渲染、缓冲缓存全部在浏览器完成,**不经过服务器转码**。

> 个人自用、持续迭代中的半成品项目,非 Emby 官方产品。

## 关于 / About

**用什么做的**

- **前端**:React 18 + Vite 5 + TypeScript 5.6 + react-router-dom 7
- **播放内核**:[libmedia](https://github.com/zhaohappy/libmedia) `@libmedia/avplayer` 1.3.1
  - 解码链路:WebCodecs(硬解/软解)→ MSE → 多线程 WebAssembly 软解自动降级
  - 自托管 34 种解码器 wasm(每种 4 个变体)在 `public/wasm/`,不依赖外网 CDN
- **无 WebGL 兜底**:`wasmShim` 伪造 WebGL 探测 + WASM 软解 + `MediaStreamTrackGenerator`
  把视频送入 `<video srcObject>`,字幕改为 DOM 覆盖层渲染
- **字幕**:Emby 字幕提取 → 固定格式 ASS(双语/仅中文、字号切换)→ libmedia DOM 字幕渲染;
  无 WebGL 模式使用自研 ASS 解析 + DOM 叠加层
- **内存缓存**:`MemoryCacheIOLoader` 在主线程用 `fetch + Range` 按 1MB 分块缓存,
  离开播放页时主动销毁 libmedia 的静态 Worker/WASM 堆
- **站点**:Emby REST API、自定义线路(localStorage 持久化)、登录页记住账号密码、
  毛玻璃银河背景(Canvas 2D)、Nginx 安全头/同源反代部署配置

**主要缺点(请先看这里)**

- **内存占用偏高**:libmedia 的 WASM 堆 + 120 秒预读包队列 + 主线程内存缓存
  (桌面上限 192MB / 移动端 96MB)叠加,长时间播放或大码率片源时标签页可达数百 MB 甚至 ~1GB;
  退出播放会主动回收缓存和 Worker,但 WASM 内存有时需要刷新页面才完全还给系统;低内存设备可能卡顿或 OOM。
- **软解吃播放终端的 CPU(不是服务器 CPU)**:HEVC 10-bit 等没有硬件解码/WebCodecs 支持时,
  只能在各观看者的浏览器里走 WASM 多线程软解,消耗的是**播放终端(电脑/手机/盒子)**的 CPU,
  表现为终端 CPU 占用升高、首帧变慢,低配终端可能卡顿;服务器仍然只做文件 IO/Range 响应,
  不做解码也不做转码,服务器 CPU 压力基本不变(主要压力是带宽/NAS 磁盘 IO)。
  极高码率/4K 高帧率片源在弱终端上可能无法实时流畅播放(本项目拒绝服务器转码/降画质)。
- **内存缓存有限**:不能缓存整部大电影,超过上限按 LRU 淘汰最久未用分块;
  快退/快进到超出缓存的区域会重新下载。
- **浏览器与环境限制**:多线程软解需要 HTTPS + COOP/COEP;无 WebGL 兜底依赖
  `MediaStreamTrackGenerator`;不同浏览器/设备行为有差异。
- **格式限制**:TrueHD 音轨无 wasm 解码器会走仅音频转码;杜比视界 Profile 5 可能颜色异常;
  启用 2FA 的账号登录页未提供动态码输入入口;MKV 内嵌超大附件(如 20MB+ 字体)已打补丁处理,
  但片头仍会读取字体附件,起播相对慢。
- **安全提示**:登录 token 存在浏览器 localStorage;勾选「记住账号密码」会以明文保存在本机,
  公用设备请勿勾选。公网部署务必使用 HTTPS,并按 `deploy/nginx.conf` 配置安全头。

## 主要功能

- 原画直连、零服务器转码;播放页右上角显示所选线路名
- HEVC 10-bit 无 WebGL 兼容播放;多音轨/多字幕轨切换
- 进度条显示多段内存缓存区间,右上角显示真实网络下载速度
- 自定义播放线路:主线路/备用线路/自定义线路,名称最多 4 字,支持编辑、删除并持久化
- 登录页记住账号密码、断点续播、播放进度上报、看完自动下一集
- 字幕多路由提取容错、ASS 固定格式归一化、字体 FontFace 注册
- 离开播放页主动清理 player、缓存分块与 libmedia 静态 Worker,播放页懒加载

## 目录结构

```
├── src/
│   ├── App.tsx / main.tsx        # 路由与入口(播放页懒加载)
│   ├── config.ts                 # 站点环境变量
│   ├── api/emby.ts               # Emby API 封装(Authorization 头鉴权)
│   ├── pages/                    # Login / Home / Library / Detail / PlayDialog / PlayerLite
│   ├── player/
│   │   ├── cacheIoLoader.ts      # 主线程内存缓存 IOLoader
│   │   ├── avplayerCleanup.ts    # 播放器销毁 + libmedia 静态 Worker 回收
│   │   ├── wasmShim.ts           # 无 WebGL 兼容探测
│   │   ├── subtitles.ts          # 字幕提取 / ASS 固定格式 / DOM 解析
│   │   ├── fonts.ts / session.ts / routes.ts / deviceProfile.ts / mobileTouch.ts
│   ├── galaxy.css / styles.css
├── public/
│   ├── wasm/                     # 自托管 libmedia 解码器 wasm
│   ├── fonts/                    # 思源黑体子集(woff2)+ fonts.json
│   ├── brand/                    # 站点图标/品牌
│   └── avatars/
├── scripts/
│   ├── patch-libmedia.mjs        # 修复 libmedia 1.3.1 MKV 大附件解析(dev/build 自动执行)
│   └── sync-brand.mjs
├── deploy/nginx.conf             # 部署示例(安全头/COOP/COEP/同源反代,需改成自己的 Emby 上游)
├── build-deploy.sh               # 构建并复制到站点目录
└── vite.config.ts
```

## 快速开始

```bash
npm install
npm run dev          # 本地开发;自动执行 libmedia 补丁
npm run build        # 生产构建,产物 dist/
```

`scripts/patch-libmedia.mjs` 会在 `predev` / `prebuild` 自动给
`node_modules/@libmedia/avplayer/dist/esm/573.avplayer.js` 打两处补丁:
超过 20MB 的 Matroska 二进制附件正确跳过,无数据的附件不创建流
(修复《宝可梦:超梦的逆袭》这类含 20MB+ 字体附件剧场版 `open stream failed, ret: -2097152`)。

部署静态站点时需满足:
- SPA 回退到 `index.html`;
- 配置 COOP/COEP 响应头(多线程软解必需);
- 建议使用 HTTPS 和 `deploy/nginx.conf` 中的安全头/CSP/同源 `/emby/` 反代示例
  (把 `upstream` 里的 `emby.example.com` 改成自己的 Emby 地址)。

## 环境变量(`.env.local`,gitignored)

| 变量 | 默认 | 说明 |
|---|---|---|
| `VITE_APP_NAME` | `Emby Cinema Pro` | 站点名 |
| `VITE_REGISTER_URL` | 空 | 注册页外链,留空隐藏 |
| `VITE_MIRROR_SERVER` | 空 | 备用线路反代地址;留空隐藏备用线路 |
| `VITE_SAME_ORIGIN_ONLY` | 关 | 置 `1` 时登录页隐藏服务器地址输入 |
| `VITE_SERVER_PLACEHOLDER` | 见代码 | 服务器地址输入框占位符 |
| `VITE_DEFAULT_SERVER` | 空 | 登录页预填服务器地址 |
| `VITE_BASE` | `/stream/` | 构建子路径 |

## 已知限制(补充)

- TrueHD 音轨无 wasm 解码器,遇到时只对音频请求服务器转码,视频仍直连
- 杜比视界 Profile 5 无解;Profile 8 按 HDR10/SDR 播放
- 2FA 账号暂不支持在网页登录页输入动态码
- 不自动降低画质;浏览器解不动的片源只能依赖软解性能
- `scripts/patch-libmedia.mjs` 针对 libmedia 1.3.1 的构建产物,升级依赖后需重新确认补丁是否仍生效

## 许可

本项目代码以 MIT 许可发布(见 LICENSE)。依赖的 libmedia 为 LGPL-3.0,
字幕字体为 OFL;仓库不包含 x264/x265 等 GPL 编码器组件。
