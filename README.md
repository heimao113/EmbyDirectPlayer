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
  启动/每次大跳转后会重新锚定向后预取历史窗口供首次快退复用;
  加载前先探测 Range 语义(206/Content-Range/Content-Length/文件版本),不规范反代自动回退内置加载器,不写入未经验证的分块;
  离开播放页时主动销毁 libmedia 的静态 Worker/WASM 堆
- **站点**:Emby REST API、自定义线路(localStorage 持久化)、登录页记住账号密码、
  毛玻璃银河背景(Canvas 2D)、Nginx 安全头/同源反代部署配置

**主要缺点(请先看这里)**

- **内存占用偏高**:libmedia 的 WASM 堆 + 60 秒预读包队列 + 主线程内存缓存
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
- **格式限制**:TrueHD 等无本地解码器的音轨在严格零转码模式下会自动切换其他可本地解码音轨,没有可用音轨时提示并可选无声播放(不请求服务器转码);PGS/HDMV 位图字幕已支持客户端解码 + Canvas overlay 渲染(含 MKV zlib 压缩 PGS 包),DVDSUB/DVBSUB 等其它位图字幕仍未支持并会明确提示,不进行服务器转换/烧录;杜比视界 Profile 5 可能颜色异常;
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
│   │   ├── rangeValidation.ts    # Range 能力探测 / 206 响应校验 / 版本变化检测
│   │   ├── subtitleSupport.ts    # 字幕编码能力与 selectSubtitle 真实结果校验
│   │   ├── pgsDecoder.ts         # 纯客户端 PGS 位图字幕解码 + Canvas overlay 渲染
│   │   ├── SeekController.ts     # seek 串行状态机(合并连点、超时、代际失效)
│   │   ├── playbackPolicy.ts     # 严格零转码策略与三级本地解码能力表
│   │   ├── playbackResolver.ts   # Direct Play 唯一解析器(不消费转码 URL)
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
├── deploy/
│   ├── nginx.conf                # 反代+安全头+4MB 切片缓存(外层 TLS / Cloudflare 部署)
│   ├── nginx-https-http3.conf    # 直接 TLS + HTTP/3(QUIC)部署模板
│   └── enable-bbr.sh             # 一键启用 BBR 拥塞控制
├── build-deploy.sh               # 构建并复制到站点目录
└── vite.config.ts
```

## 快速开始

```bash
npm install
npm run dev          # 本地开发;自动执行 libmedia 补丁
npm run build        # 生产构建,产物 dist/
```

`scripts/patch-libmedia.mjs` 会在 `predev` / `prebuild` 自动给 libmedia 打补丁:
- **Matroska 大附件**:超过 20MB 的二进制附件正确跳过,无数据的附件不创建流
  (修复《宝可梦:超梦的逆袭》这类含 20MB+ 字体附件剧场版 `open stream failed, ret: -2097152`);
- **Matroska cues 跳转**:按目标轨道选择目标之前最近的关键帧,修复快退 10 秒只退 1~5 秒的错位;
- **seek 同步**:音频 seek 同步不再等待 60 秒预读队列填满,快退/快进从卡顿约 4 秒降到 0.5 秒级;
- **字幕渲染器**:并发重建字幕渲染器时先销毁旧实例,避免留下两个 `.ASS-box` 导致字幕消失/串轨。

### 服务器部署与加速

```bash
./build-deploy.sh                          # 构建并部署到 /var/www/emby/stream(base=/stream/)
sudo bash deploy/enable-bbr.sh             # 海外 Linux 服务器启用 BBR(fq + bbr)
```

Nginx 配置按 TLS 终止方式二选一:

- `deploy/nginx.conf`:外层反代/Cloudflare 终止 TLS 时使用(HTTP 80);
- `deploy/nginx-https-http3.conf`:Nginx 直接终结 TLS 并提供 HTTP/3(QUIC)。

使用前把占位符替换成自己的值:
- `emby.example.com`(upstream、`proxy_ssl_name`、`Host` 三处);
- `player.example.com` 和证书路径(仅 HTTPS/HTTP3 配置);
- `root /var/www/emby` 对应 `build-deploy.sh` 默认目录 `SITE=/var/www/emby/stream` 和 `base=/stream/`,自定义时同步修改。

配置已包含:
- 安全头 / CSP / HSTS、COOP/COEP;
- 登录限流、脱敏访问日志;
- `/emby/` 同源反代(透传 Authorization);
- **4MB 切片缓存**:仅缓存 `/emby/Videos/.../stream` 视频流到 `/dev/shm/emby_cache`(默认 `max_size=1g`,大内存机器可调高),
  `slice 4m` 与 Range 拖动对齐,多人看同一片/快进可直接命中内存盘;
  cache key 包含 `Authorization`,避免不同权限账号串缓存;API/字幕/进度不缓存。
  若 `/dev/shm` 太小,把 `proxy_cache_path` 改到 SSD 路径或调小 `max_size`。

依赖说明:切片缓存需要 nginx 编译了 `http_slice_module`(常见发行版默认自带,可用 `nginx -V 2>&1 | grep slice` 确认)。

HTTP/3 额外要求:
- nginx >= 1.25.1 且编译了 `--with-http_v3_module`(`nginx -V 2>&1 | grep http_v3`);
- 防火墙/安全组放行 TCP 443 和 UDP 443;
- 浏览器通过 HTTPS 访问,响应头 `Alt-Svc: h3=":443"` 会自动告知升级;
- 检查:`sudo nginx -t && sudo systemctl reload nginx`,`curl -I --http3 https://你的域名/stream/`。

部署后若使用外层 TLS(Cloudflare),HTTP/3 在外层开启即可,内层 `deploy/nginx.conf` 的切片缓存仍然生效。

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

- TrueHD / MLP 音轨无 wasm 解码器,遇到时只使用片内其他可本地解码音轨或无声播放,不请求服务器音频转码
- 杜比视界 Profile 5 无解;Profile 8 按 HDR10/SDR 播放
- 2FA 账号暂不支持在网页登录页输入动态码
- 不自动降低画质;浏览器解不动的片源只能依赖软解性能
- `scripts/patch-libmedia.mjs` 针对 libmedia 1.3.1 的构建产物,升级依赖后需重新确认补丁是否仍生效

## 许可

本项目代码以 MIT 许可发布(见 LICENSE)。依赖的 libmedia 为 LGPL-3.0,
字幕字体为 OFL;仓库不包含 x264/x265 等 GPL 编码器组件。
