#!/usr/bin/env bash
# patch-compound.sh —— 重放 pi-compound 的本地补丁（幂等，可反复跑）。
#
# `pi update` 会覆盖 node_modules 里的源码，这 5 处补丁会全部丢失。跑一次这个脚本恢复。
#
# 补丁清单（都是实测踩出来的，见 README「pi-compound 补丁」一节）：
#   1. parseJsonLoose + salvageTruncatedJson：容错解析（带前言 / ```json 围栏 / 被截断）
#   2. 两处 complete() 加 maxTokens: 8192：防止输出被静默截断
#   3. MAX_TRANSCRIPT_CHARS 400_000 → 120_000：40 万字符≈10 万 token，对 16k 输出模型是浪费
#   4. resolveGateModel 跟随 stage1 模型：上游硬编码 anthropic/claude-opus-4-5，
#      本机无该凭据 → 调用返回 0 token / blocks=[] → 报 "Unexpected end of JSON input"
#   5. stage2 失败时把原始响应落盘到 .log/stage2-raw-*.txt（诊断用）
#
# 用法：
#   bash patch-compound.sh            # 打补丁
#   bash patch-compound.sh --check    # 只报告哪些补丁在位，不修改
set -uo pipefail

TARGET="${COMPOUND_SRC:-/root/.pi/agent/npm/node_modules/pi-compound/src/index.ts}"
CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1

if [ ! -f "$TARGET" ]; then
	echo "✗ 找不到 $TARGET（pi-compound 没装？）"
	exit 1
fi

has() { grep -qF "$1" "$TARGET" 2>/dev/null; }

report() {
	local label="$1" marker="$2"
	if has "$marker"; then
		echo "  ✓ $label"
	else
		echo "  ✗ $label"
	fi
}

echo "目标：$TARGET"
echo "补丁状态："
report "1. 容错解析（parseJsonLoose / salvage）" "salvageTruncatedJson"
report "2. maxTokens: 8192" "maxTokens: 8192"
report "3. transcript 上限 120k" "MAX_TRANSCRIPT_CHARS = 120_000"
report "4. gate 跟随 stage1 模型" "if (!flags.gateModel)"
report "5. stage2 原始响应落盘" "stage2-raw-"

if [ "$CHECK" = "1" ]; then
	echo
	has "salvageTruncatedJson" && has "maxTokens: 8192" && has "MAX_TRANSCRIPT_CHARS = 120_000" && has "if (!flags.gateModel)" \
		&& echo "全部补丁在位" || { echo "有补丁缺失——跑不带 --check 的版本重放"; exit 1; }
	exit 0
fi

node "$(dirname "$0")/patch-compound.mjs" "$TARGET"
