#!/bin/bash
# WorkBuddy 每日自动签到守护
#
# 上游 operit-connect-workbuddy 的 start_all.sh / watchdog.sh 会检查
# $CHECKIN_DIR/checkin_daily.sh + checkin_daily.pid，但仓库里没分发这个脚本。
# 这个文件就是把它补上（本项目新增，不属于上游代码）。
#
# 行为：
#   · 每 60 秒醒一次，到了 CHECK_HOUR 且今天还没签，就对 cn / global 各调一次
#     POST /admin/checkin/all（幂等：已签会返回 alreadyClaimed，算成功）
#   · 国际版常常「签到活动未开启或已过期」——这种也标记为今天已处理，
#     否则会每 60 秒锤一次上游
#   · 失败保留未完成状态，最多每 RETRY_MIN 分钟重试一次，直到当天成功
#   · 只用 curl + 自带 pidfile/lock，不依赖 crontab / systemd / node
#
# 环境变量：
#   WORKBUDDY_BRIDGE_URL  服务地址，默认 http://127.0.0.1:8787
#   CHECKIN_DIR           本目录，默认 /root/workbuddy-checkin
#   CHECK_HOUR            每天几点后开始签，默认 9
#   RETRY_MIN             失败重试间隔（分钟），默认 30

BRIDGE_URL="${WORKBUDDY_BRIDGE_URL:-http://127.0.0.1:8787}"
CHECKIN_DIR="${CHECKIN_DIR:-/root/workbuddy-checkin}"
CHECK_HOUR="${CHECK_HOUR:-9}"
RETRY_MIN="${RETRY_MIN:-30}"
REGIONS="cn global"

PID_FILE="$CHECKIN_DIR/checkin_daily.pid"
LOCK_DIR="$CHECKIN_DIR/checkin.lock"
LOG_FILE="$CHECKIN_DIR/checkin.log"

log_line() {
    echo "[$(date '+%F %T')] $1" >> "$LOG_FILE"
}

day() { date '+%F'; }
hour() { date '+%H' | sed 's/^0//'; }

# 防重入：目录原子锁
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    HOLDER=$(cat "$LOCK_DIR/pid" 2>/dev/null)
    if [ -n "$HOLDER" ] && kill -0 "$HOLDER" 2>/dev/null; then
        log_line "签到守护已在运行：PID $HOLDER"
        exit 0
    fi
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR" 2>/dev/null || exit 0
fi
echo $$ > "$LOCK_DIR/pid"
echo $$ > "$PID_FILE"
trap 'rm -rf "$LOCK_DIR"' EXIT

log_line "签到守护启动：PID $$，${CHECK_HOUR} 点后开始，失败每 ${RETRY_MIN} 分钟重试，区域：$REGIONS"

# 把 /admin/checkin/all 的返回分类成 DONE / NO_ACTIVITY / NO_ACCOUNT / FAIL <原因>
classify() {
    node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let j;
  try { j = JSON.parse(s); } catch { console.log("FAIL 返回不是 JSON：" + s.slice(0, 80)); return; }
  const rows = Array.isArray(j.results) ? j.results : [];
  if (rows.length === 0) { console.log("NO_ACCOUNT"); return; }
  const done = rows.every((r) => r.ok === true || r.alreadyClaimed === true);
  if (done) { console.log("DONE"); return; }
  const text = rows.map((r) => String(r.message || r.code || "?")).join(" | ");
  if (/未开启|已过期|not available|expired/i.test(text)) { console.log("NO_ACTIVITY"); return; }
  console.log("FAIL " + text);
});
' 2>/dev/null || echo "FAIL node 解析失败"
}

checkin_region() {
    local region="$1"
    local state="$CHECKIN_DIR/.done-$region"
    [ "$(cat "$state" 2>/dev/null)" = "$(day)" ] && return 0

    local body verdict
    body=$(curl -sS -m 60 -X POST "$BRIDGE_URL/admin/checkin/all" \
        -H 'Content-Type: application/json' -d "{\"region\":\"$region\"}" 2>&1) || {
        log_line "$region 请求失败：${body:0:120}"
        return 1
    }
    verdict=$(printf '%s' "$body" | classify)
    case "$verdict" in
        DONE)
            echo "$(day)" > "$state"
            log_line "$region 签到完成：$(printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log((j.results||[]).map(r=>`+${r.credit||0}积分/连签${r.streakDays||0}天${r.alreadyClaimed?"(已签)":""}`).join(" "))}catch{console.log("")}})')"
            return 0
            ;;
        NO_ACTIVITY)
            echo "$(day)" > "$state"
            log_line "$region 无进行中的签到活动，今天标记为已处理"
            return 0
            ;;
        NO_ACCOUNT)
            log_line "$region 没有已登录账号，跳过"
            return 1
            ;;
        *)
            log_line "$region 签到失败：${verdict#FAIL }"
            return 1
            ;;
    esac
}

last_try=0
while true; do
    now=$(date +%s)
    if [ "$(hour)" -ge "$CHECK_HOUR" ] || [ "$(hour)" -lt 4 ]; then
        pending=0
        for region in $REGIONS; do
            [ "$(cat "$CHECKIN_DIR/.done-$region" 2>/dev/null)" = "$(day)" ] || pending=1
        done
        if [ "$pending" = "1" ] && [ $((now - last_try)) -ge $((RETRY_MIN * 60)) ]; then
            last_try=$now
            for region in $REGIONS; do
                checkin_region "$region"
            done
        fi
    fi
    sleep 60
done
