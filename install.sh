#!/usr/bin/env bash
# 把 pi-connect-workbuddy 装到本机：
#   1) 反代服务文件同步到 $WORKBUDDY_BRIDGE_DIR（默认 /root/workbuddy-bridge），
#      只覆盖服务文件，绝不动 config.json / creds / 日志；
#   2) 扩展软链到 ~/.pi/agent/extensions/workbuddy，Pi 下次启动即加载；
#   3) 幂等启动服务与守护进程，最后打印状态。
#
# 用法：bash install.sh [--no-start]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_DIR="${WORKBUDDY_BRIDGE_DIR:-/root/workbuddy-bridge}"
CHECKIN_DIR="${CHECKIN_DIR:-/root/workbuddy-checkin}"
EXT_DIR="${HOME}/.pi/agent/extensions/workbuddy"
NO_START=0
[ "${1:-}" = "--no-start" ] && NO_START=1

echo "== 1/3 同步反代服务到 ${BRIDGE_DIR}"
mkdir -p "$BRIDGE_DIR"
for f in server.mjs activities.json promotions.json watchdog.sh start_all.sh; do
	src="$ROOT/bridge/$f"
	[ -f "$src" ] || continue
	dst="$BRIDGE_DIR/$f"
	if [ -f "$dst" ] && ! cmp -s "$src" "$dst"; then
		cp -f "$dst" "$dst.bak.$(date +%Y%m%d%H%M%S)"
		echo "   备份旧文件 $f"
	fi
	if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
		cp -f "$src" "$dst"
		echo "   更新 $f"
	fi
done
chmod +x "$BRIDGE_DIR"/*.sh 2>/dev/null || true

# 每日签到守护：上游 start_all.sh 会检查这个路径与 pid 文件，但仓库里没分发脚本。
# 这份是本项目补的（上游那份不存在），只写脚本，不碰其它东西。
echo "== 1.5/3 部署每日签到守护到 ${CHECKIN_DIR}"
mkdir -p "$CHECKIN_DIR"
cp -f "$ROOT/bridge/checkin_daily.sh" "$CHECKIN_DIR/checkin_daily.sh"
chmod +x "$CHECKIN_DIR/checkin_daily.sh"
echo "   ${CHECKIN_DIR}/checkin_daily.sh → 日志 ${CHECKIN_DIR}/checkin.log"

echo "== 2/3 链接 Pi 扩展"
mkdir -p "$(dirname "$EXT_DIR")"
ln -sfn "$ROOT/extensions/workbuddy" "$EXT_DIR"
echo "   ${EXT_DIR} -> ${ROOT}/extensions/workbuddy"

if [ "$NO_START" = "1" ]; then
	echo "== 3/3 跳过启动（--no-start）"
	exit 0
fi

echo "== 3/3 启动服务、守护与签到守护"
bash "$BRIDGE_DIR/start_all.sh"
bash "$BRIDGE_DIR/start_all.sh" --status

cat <<'TIP'

下一步：
  · 重启 Pi（或 /reload）让扩展生效
  · /wb            面板：服务状态 + 双区域账号 / 积分 / 活动
  · /wb login cn   发起登录（授权链接自动进剪贴板并打开）
  · /model         选 WorkBuddy 国内版 / 国际版 下的模型
TIP
