# Emby 直连播放器

一个纯前端的 Emby 第三方 Web 播放器。核心目标:**服务器零转码、浏览器原画直连**——
播放时源文件原样输出(`stream.mkv?Static=true`),视频解码全部发生在浏览器端,
源站只做文件 IO,多人在看也不吃 CPU。

> 纯静态单页应用(React + Vite),登录你自己的 Emby 即用,不经过任何第三方后端。

## 功能特性

### 播放内核([libmedia](https://github.com/zhaohappy/libmedia) 三管线)
- **原画直连优先**:所有容器永远先直连,不自动降画质;视频原样传输
- **三管线自动降级**:WebCodecs 硬解 → MSE 原生(HDR 直通)→ WebAssembly 软解,
  按 `VideoDecoder.isConfigSupported` 预热探测,失败自动下沉并重建播放器
- **多线程软解**:页面带 COOP/COEP 响应头解锁 `SharedArrayBuffer`,4K HEVC 软解实时可跑
- **AAC 5.1 黑屏修复**:libmedia demuxer 对部分 AAC 轨道写出的声道布局非法(-1 声道),
  播放前通过 `findBestStream` 回调 + `codecparProxy` 直接改写堆内存为标准布局
- **看门狗自愈**:视频停滞 / 音频渲染停滞双看门狗,自动重载恢复;
  慢线路 20 秒启动宽限,重载后重新挂载外挂字幕(保证各线路字幕表现一致)
- **自适应预载**:按内容码率决定首段 Range 预载量(8–64 MB)

### 字幕
- 文本字幕(ASS/SSA/SRT/VTT/TTML)统一**固定格式渲染**:思源黑体、底部居中、双语按行堆叠
- 字幕内容经 Emby 提取接口无条件获取,不依赖 demuxer 对内封字幕轨的解包能力
- PGS/DVB 位图字幕由 libmedia 原生绘制
- 自托管思源黑体子集(woff2 给 CSS / ttf 给 libass)+ 浏览器本机字体兜底,告别豆腐块
- 日文事件行可按偏好剥离(纯中文模式)

### 站点功能
- UHD 式首页:全屏 Hero 大图(推荐内容从指定媒体库**随机抽取**)+ 缩略切换器 + 继续观看 + 各库海报行
- 媒体库 / 搜索 / 详情 / 分季分集列表 / 立即播放
- 断点续播(位置钳制防坏数据)+ 播放进度上报 + 看完标记 + 看完自动下一集
- **备用线路**:详情页一键切换反代出口,播放链路(PlaybackInfo/媒体流/字幕/进度)整体切换,登录态通用
- 播放链路诊断面板:管线、直连状态、码率走势实时可见
- 快捷键:空格暂停、←/→ 快进退、F 全屏、↑/↓ 音量

## 播放链路

```
登录(AuthenticateByName,token 存 localStorage)
   ↓
PlaybackInfo(DeviceProfile 声明直连能力,服务器确认 SupportsDirectPlay)
   ↓
libmedia AVPlayer.load(stream.mkv?Static=true, FetchIO + Range)
   ├─ WebCodecs 硬解(首选)
   ├─ MSE(HDR/兼容场景)
   └─ WASM 软解(兜底,多线程)
   ↓
LOADED 事件 → 续播定位(超出片长自动回 0)→ play
   ↓
外挂字幕:Emby 提取接口 → ASS 归一化(固定格式)→ loadExternalSubtitle
   ↓
进度上报:起播 + 每 10 秒 + Stopped(位置钳制防历史坏数据)
```

## 目录结构

```
├── index.html                 # 入口(标题/favicon)
├── src/
│   ├── config.ts              # ★ 站点配置(env 驱动:.env.local 覆盖)
│   ├── api/
│   │   ├── emby.ts            # EmbyApi:登录/PlaybackInfo/进度/字幕提取/withServer 线路克隆
│   │   └── types.ts           # Emby 接口类型
│   ├── player/
│   │   ├── session.ts         # 播放会话(含备用线路地址,sessionStorage 6h 过期)
│   │   ├── deviceProfile.ts   # 直连能力声明 + 音轨优选 + AAC 本地解码判定
│   │   ├── subtitles.ts       # 字幕提取多 URL 兜底 + ASS 归一化 + 双语处理
│   │   ├── fonts.ts           # 字体清单/注册(libass 与 CSS 双格式)
│   │   └── jassubHost.ts      # JASSUB 宿主(回退通道)
│   ├── pages/
│   │   ├── Login.tsx          # 登录(用户名/密码,注册外链)
│   │   ├── Home.tsx           # 首页(Hero 随机推荐 / 继续观看 / 库行)
│   │   ├── Library.tsx        # 媒体库浏览/搜索
│   │   ├── Detail.tsx         # 详情(直接开播 + 备用线路按钮)
│   │   └── PlayerLite.tsx     # ★ 播放页(libmedia 集成/看门狗/诊断面板/控制栏)
│   └── components/            # Header / PosterCard
├── public/
│   ├── wasm/                  # 自托管 libmedia 解码器(13 编解码器 × 4 变体)
│   └── fonts/                 # 思源黑体子集(woff2 + ttf 双格式,原因见下)
├── build-deploy.sh            # 构建并部署到 Nginx/OpenResty 站点目录
└── vite.config.ts             # base=/stream/,avplayer 分块与 wasm 拷贝
```

## 快速开始

### 方式一:一键安装到 Linux 服务器(推荐,无需 Node)

```bash
curl -fsSL https://raw.githubusercontent.com/heimao113/EMBY-/main/install.sh | sudo bash
```

Docker 一键部署(已装 Docker 的服务器,纯镜像加载,无需 Node/源码):

```bash
wget -qO /tmp/imgrel.tar.gz "https://github.com/heimao113/EmbyDirectPlayer/archive/refs/heads/image-release.tar.gz" \
  && mkdir -p /tmp/imgrel \
  && tar -xzf /tmp/imgrel.tar.gz -C /tmp/imgrel \
  && sudo docker load -i /tmp/imgrel/EmbyDirectPlayer-image-release/embydirectplayer-image.tar.gz \
  && sudo docker run -d --name emby-player --restart unless-stopped \
       -p 0.0.0.0:8892:443 \
       ghcr.io/heimao113/embydirectplayer:latest
```

- 下载最新镜像 → `docker load` 载入 → 启动,一条命令完成
- 单入口:**8892(HTTPS)**,访问时地址栏务必带 `https://`(自签证书,首次接受一次警告)
- 端口仅绑定 IPv4;外部端口(8892)可自行修改
- 如需 HTTP 备用入口,可在运行参数中追加 `-p 0.0.0.0:8891:80`

以后更新:重跑同一条命令(重新下载新镜像并重启容器)。

绑定域名 + 自动 HTTPS(可选,nginx 方式部署的才需要):

```bash
curl -fsSL https://raw.githubusercontent.com/heimao113/EMBY-/main/install.sh | sudo bash -s -- --domain player.example.com
```

以后更新:重跑同一条命令即可拉取最新构建。

### 卸载

Linux(一键安装版):

```bash
curl -fsSL https://raw.githubusercontent.com/heimao113/EMBY-/main/install.sh | sudo bash -s -- --uninstall
```

移除网页文件与站点配置(nginx 本体保留);如 nginx 也不再需要:`apt remove --purge nginx && apt autoremove`。

Docker 版:

```bash
docker compose -f deploy/docker-compose.yml down --rmi local
```

移除容器与本地构建的镜像(网页文件在容器内,随容器删除)。

### 方式二:从源码运行

```bash
npm install
npm run dev          # 开发
npm run build        # 产物 dist/(base 由 VITE_BASE 决定,默认 /stream/)
./build-deploy.sh    # 构建并部署(SITE 环境变量指定目标目录)
```

部署的静态服务器**必须配 SPA 回退**(所有路径回落 index.html),否则刷新子路径会 404(nginx 示例见下方部署要点)。

### Docker 部署(可选)

```bash
docker compose -f deploy/docker-compose.yml up -d --build   # 80(HTTP)+ 8443(HTTPS 自签)
```

内置 nginx 已配好 SPA 回退、COOP/COEP、静态资源缓存策略,无需宿主机任何配置。
- 端口仅绑定 **IPv4**(0.0.0.0,不在 v6 上部署任何监听)
- `https://服务器IPv4:8443` — **唯一入口(HTTPS)**:多线程软解解锁,弱设备播放更流畅(自签证书,浏览器警告一次即可;地址栏务必带 https://)

部署后访问 `https://你的域名/stream/`,填入你的 Emby 服务器地址与账号登录即可。

## 配置(.env.local,gitignored)

所有站点私有值通过 `.env.local` 注入(参考 Vite 环境变量约定),仓库内不含任何私有信息:

| 变量 | 默认 | 说明 |
|---|---|---|
| `VITE_APP_NAME` | `Emby 直连播放器` | 站点名(浏览器标签) |
| `VITE_REGISTER_URL` | 空 | 注册页外链;留空隐藏注册入口 |
| `VITE_MIRROR_SERVER` | 空 | 备用反代线路;留空隐藏"备用线路"按钮 |
| `VITE_SAME_ORIGIN_ONLY` | 关 | 置 `1` 时登录页隐藏服务器地址输入(与 Emby 同域部署) |
| `VITE_SERVER_PLACEHOLDER` | 见代码 | 登录页服务器输入框占位符 |
| `VITE_BASE` | `/stream/` | 构建子路径(vite base) |

`.env.local` 示例:

```ini
VITE_APP_NAME=我的影院
VITE_REGISTER_URL=https://example.com/register
VITE_MIRROR_SERVER=https://emby2.example.com
VITE_SAME_ORIGIN_ONLY=1
VITE_BASE=/stream/
```

## 部署要点

### 1. COOP/COEP(多线程软解必需)

播放器路径的响应头必须带:

```nginx
add_header Cross-Origin-Opener-Policy same-origin always;
add_header Cross-Origin-Embedder-Policy credentialless always;
```

### 2. 静态资源缓存(推荐)

```nginx
# vite 内容哈希产物:一年不可变
location ~* "^/stream/assets/.+-[0-9A-Za-z_-]{8}\.(js|css)$" {
    root /var/www;
    add_header Cache-Control "public, max-age=31536000, immutable";
}
# 入口 HTML:永远协商,发版立即生效
location = /stream/index.html {
    add_header Cache-Control "no-cache";
    # COOP/COEP 同样要带
}
# wasm/字体:1 天
location /stream/ {
    add_header Cache-Control "public, max-age=86400";
    # COOP/COEP 同样要带
}
```

反代 Emby API 时**不要**覆盖 `Cache-Control`——Emby 对海报自带
`public, max-age=86400`,覆盖成 no-cache 会让全站图片失去缓存。

### 3. 备用反代线路(Caddy 示例)

```caddy
emby1.example.com {
    reverse_proxy https://源站IP:443 {
        transport http {
            tls_server_name emby.example.com   # 回源 SNI
        }
        header_up Host emby.example.com        # 回源 Host
        flush_interval -1                      # 视频流边收边发
        tls_insecure_skip_verify               # 源站用 CF Origin 证书时需要
    }
}
```

## 隐私与安全

- 仓库不含任何凭据/服务器 IP/内网信息/私有域名;登录 token 只存浏览器 localStorage
- 站点私有值(站名/注册页/备用线路)全部走 `.env.local`(gitignored),仓库内只有通用默认值
- 内部文档、测试脚本(含会话注入的验证脚本)均在 `.gitignore` 中,不入库

## 已知限制

- TrueHD 音轨无 wasm 解码器,遇到时会请求服务器做音频转码(视频仍直连)
- 杜比视界 Profile 5 无解(会色彩异常);Profile 8 按 HDR10/SDR 播
- 启用了二步验证的 Emby 账号无法登录:登录页不提供动态码输入。源码登录逻辑兼容 Emby 2FA 插件的 `密码:动态码` 拼接惯例(如 LDAP/2FA 插件),但网页端未提供入口;需要 2FA 的账号请暂用官方客户端
- 网页端不发起任何转码:硬解不可用且 WASM 也带不动的极高码率片源只能靠多线程软解

## 致谢

- [libmedia](https://github.com/zhaohappy/libmedia)(LGPL-3.0)——播放内核
- [JASSUB](https://github.com/YouTube-Extension/JASSUB)——libass wasm 字幕渲染(回退通道)
- [思源黑体](https://github.com/adobe-fonts/source-han-sans)(OFL)——字幕字体
- [TMDB](https://www.themoviedb.org/)——影片元数据(由 Emby 服务端获取)

## 许可

本项目代码以 MIT 许可发布(见 LICENSE);依赖的 libmedia 为 LGPL-3.0,
未引入 x264/x265 等 GPL 编码器组件。
