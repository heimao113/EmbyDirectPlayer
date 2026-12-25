#!/usr/bin/env bash
# 在海外 Linux 服务器启用 BBR 拥塞控制(改善高 RTT/丢包下的视频拉流与快进恢复速度)
# 用法: sudo bash deploy/enable-bbr.sh
set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "请用 root 执行: sudo bash deploy/enable-bbr.sh" >&2
  exit 1
fi

if ! modprobe tcp_bbr 2>/dev/null; then
  echo "当前内核不支持 tcp_bbr 模块,请先确认内核版本 >= 4.9" >&2
  exit 1
fi

echo "tcp_bbr" > /etc/modules-load.d/bbr.conf
cat > /etc/sysctl.d/99-emby-bbr.conf <<'EOF'
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
EOF
sysctl --system >/dev/null

echo "已启用:"
echo "  net.core.default_qdisc         = $(sysctl -n net.core.default_qdisc)"
echo "  net.ipv4.tcp_congestion_control = $(sysctl -n net.ipv4.tcp_congestion_control)"
echo "  tcp_available_congestion_control = $(sysctl -n net.ipv4.tcp_available_congestion_control)"
