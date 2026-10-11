#!/usr/bin/env bash
# Emby 直连播放器 一键安装:下载最新构建 + 自动配置 nginx
# 用法:
#   curl -fsSL https://raw.githubusercontent.com/heimao113/EMBY-/main/install.sh | sudo bash
#   可选参数:--domain 域名   (绑定域名并自动签发 HTTPS 证书,需 80/443 可达)
set -euo pipefail

REPO_RAW="https://raw.githubusercontent.com/heimao113/EMBY-/main"
TARBALL="https://github.com/heimao113/EMBY-/archive/refs/heads/latest-build.tar.gz"
WEB_ROOT="/var/www/emby-player"
DOMAIN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --domain=*) DOMAIN="${1#*=}"; shift ;;
    --port) PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --docker) MODE="docker"; shift ;;
    *) echo "未知参数: $1"; exit 1 ;;
  esac
  shift || true
done

echo "==> 1/5 检测/安装 nginx"
if ! command -v nginx >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y nginx
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y nginx
  elif command -v yum >/dev/null 2>&1; then
    yum install -y nginx
  else
    echo "未识别的包管理器,请手动安装 nginx 后重试"; exit 1
  fi
fi
systemctl enable --now nginx >/dev/null 2>&1 || true

echo "==> 2/5 下载最新构建"
mkdir -p "$WEB_ROOT"
curl -fsSL -o /tmp/emby-player.tar.gz "$TARBALL"
rm -rf "$WEB_ROOT"/*
tar -xzf /tmp/emby-player.tar.gz -C "$WEB_ROOT" --strip-components=1

echo "==> 3/5 生成站点配置(SPA 回退 + COOP/COEP + 缓存)"
# Docker 部署模式:安装 Docker(如缺)→ 拉取仓库 → 构建镜像并启动(80/8443 双入口)
if [[ "${MODE:-install}" == "docker" ]]; then
  echo "==> Docker 部署模式"
  if ! command -v docker >/dev/null 2>&1; then
    echo "==> 未检测到 Docker,自动安装…"
    curl -fsSL https://get.docker.com | sh
  fi
  docker compose version >/dev/null 2>&1 || { echo "缺少 docker compose 插件,请升级 Docker"; exit 1; }
  APP_DIR="/opt/EmbyDirectPlayer"
  mkdir -p "$APP_DIR"
  echo "==> 拉取源码到 $APP_DIR …"
  wget -qO /tmp/repo.tar.gz https://github.com/heimao113/EMBY-/archive/refs/heads/main.tar.gz
  tar -xzf /tmp/repo.tar.gz -C "$APP_DIR" --strip-components=1
  cd "$APP_DIR"
  echo "==> 构建镜像并启动(首次构建需要几分钟)…"
  docker compose -f deploy/docker-compose.yml up -d --build
  IP=$(curl -fsSL -m 5 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')
  echo
  echo "✅ Docker 部署完成"
  echo "   HTTP  : http://${IP}:8080"
  echo "   HTTPS : https://${IP}:8443(自签证书,首次访问接受警告)"
  echo "   更新  : cd $APP_DIR && git pull && docker compose -f deploy/docker-compose.yml up -d --build"
  exit 0
fi

# 卸载模式:移除网页文件与站点配置(nginx 本体保留)
if [[ "${MODE:-install}" == "uninstall" ]]; then
  echo "==> 卸载 Emby 直连播放器"
  rm -rf /var/www/emby-player
  rm -f /etc/nginx/conf.d/emby-player.conf
  if nginx -t 2>/dev/null; then
    systemctl reload nginx 2>/dev/null || systemctl restart nginx 2>/dev/null || true
  fi
  echo "✅ 已卸载(网页文件与站点配置已移除;nginx 本体保留)"
  echo "   如 nginx 也不再需要: apt remove --purge nginx && apt autoremove"
  exit 0
fi

# 端口探测:按候选顺序找第一个空闲端口;可用 --port 手动指定
if [[ -z "${PORT:-}" ]]; then
  for P in 80 8080 8880 8081 9800 18080; do
    if (exec 3<>/dev/tcp/127.0.0.1/$P) 2>/dev/null; then
      exec 3>&- 3<&- || true
      continue
    fi
    PORT=$P
    break
  done
fi
if [[ -z "${PORT:-}" ]]; then
  echo "✗ 部署未成功:候选端口 80/8080/8880/8081/9800/18080 全部被占用。"
  echo "  查看本机已占用端口: ss -tlnp"
  echo "  指定一个空闲端口重试: bash install.sh --port 端口号"
  exit 1
fi
echo "==> 使用端口: $PORT"
SSL_PORT=$((PORT + 1))

# 自签证书:HTTP(IP)访问时浏览器会忽略 COOP/COEP 头 → 多线程软解被禁 → 卡顿杂音;
# HTTPS 访问解锁多线程软解。局域网自用接受一次自签警告即可。
mkdir -p /etc/nginx/ssl
if [[ ! -s /etc/nginx/ssl/emby-player.crt ]]; then
  openssl req -x509 -newkey rsa:2048 -keyout /etc/nginx/ssl/emby-player.key \
    -out /etc/nginx/ssl/emby-player.crt -days 3650 -nodes -subj "/CN=emby-player.lan" 2>/dev/null
fi
CONF=""
for D in /etc/nginx/conf.d /etc/nginx/sites-available; do
  [[ -d "$D" ]] && CONF="$D/emby-player.conf" && break
done
[[ -z "$CONF" ]] && CONF="/etc/nginx/conf.d/emby-player.conf"

SERVER_BLOCK="server {
    listen 0.0.0.0:$PORT;
    listen 0.0.0.0:${SSL_PORT} ssl;
    ssl_certificate /etc/nginx/ssl/emby-player.crt;
    ssl_certificate_key /etc/nginx/ssl/emby-player.key;
    root $WEB_ROOT;
    index index.html;
    location /assets/ {
        try_files \$uri =404;
        add_header Cache-Control \"public, max-age=31536000, immutable\";
    }
    location / {
        try_files \$uri \$uri/ /index.html;
    }
    location = /index.html {
        add_header Cache-Control \"no-cache\";
    }
    add_header Cross-Origin-Opener-Policy same-origin always;
    add_header Cross-Origin-Embedder-Policy credentialless always;
}"

if [[ -n "$DOMAIN" ]]; then
  SERVER_BLOCK=$(echo "$SERVER_BLOCK" | sed "s/listen 80;/listen 80;\\n    listen 443 ssl;/; s/server_name ;//")
  SERVER_BLOCK="${SERVER_BLOCK/server \{/server {
    server_name $DOMAIN;
    listen 443 ssl;
    ssl_certificate /etc/ssl/emby-player/cert.pem;
    ssl_certificate_key /etc/ssl/emby-player/key.pem;}"
  mkdir -p /etc/ssl/emby-player
fi

echo "$SERVER_BLOCK" > "$CONF"

echo "==> 4/5 (可选)为域名 $DOMAIN 申请 HTTPS 证书"
if [[ -n "$DOMAIN" ]] && command -v certbot >/dev/null 2>&1; then
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m admin@example.com || echo "证书签发失败,可稍后重跑: certbot --nginx -d $DOMAIN"
elif [[ -n "$DOMAIN" ]]; then
  echo "未安装 certbot;HTTPS 证书可稍后安装: apt install -y certbot python3-certbot-nginx && certbot --nginx -d $DOMAIN"
fi

echo "==> 5/5 校验并重载"
nginx -t
systemctl reload nginx 2>/dev/null || systemctl restart nginx 2>/dev/null || (systemctl enable --now nginx && sleep 1)

IP=$(curl -fsSL -m 5 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')
HTTP_URL="http://${IP}"
[[ "$PORT" != "80" ]] && HTTP_URL="${HTTP_URL}:${PORT}"
HTTPS_URL="https://${IP}:${SSL_PORT}"
[[ -n "$DOMAIN" ]] && HTTPS_URL="https://$DOMAIN"

# ---- 部署结果自检:失败时把原因写明白 ----
HTTP_CODE="000"
if command -v curl >/dev/null 2>&1; then
  sleep 1
  HTTP_CODE=$(curl -sk -o /dev/null -w '%{http_code}' -m 5 "https://127.0.0.1:${SSL_PORT}/" 2>/dev/null || echo 000)
fi
echo
if [[ "$HTTP_CODE" == "200" ]]; then
  echo "✅ 部署成功"
  echo "   HTTP  入口: ${HTTP_URL}(兼容入口)"
  echo "   HTTPS 入口: ${HTTPS_URL}(推荐:解锁多线程软解,播放更流畅;首次访问需接受自签证书警告)"
  echo "   用户打开网址 → 填 Emby 服务器地址 + 账号密码 即可使用"
  echo "   说明: HTTP 访问时浏览器会忽略 COOP/COEP 头 → 软解退化为单线程(可能卡顿/杂音);"
  echo "         HTTPS 访问则多线程软解解锁。原因: 非 HTTPS 来源被视为不可信,跨域隔离被禁用。"
  echo "   以后更新: 重跑本脚本即可拉取最新构建"
else
  echo "⚠ 部署未成功(本机 $PORT 返回 $HTTP_CODE)。常见原因按顺序排查:"
  echo "   1) 端口被其他程序抢占: ss -tlnp | grep $PORT"
  echo "      → 换端口重跑: bash install.sh --port 端口号"
  echo "   2) nginx 启动失败: journalctl -u nginx --no-pager | tail -10"
  echo "   3) 防火墙未放行 $PORT(表现为本机正常、远程打不开): 放行后重试"
  exit 1
fi
