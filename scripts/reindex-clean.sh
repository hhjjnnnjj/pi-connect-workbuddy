#!/usr/bin/env bash
# reindex-clean.sh —— 干净重建 pi-context-engine 索引。
#
# 为什么需要这套笨办法（2026-12-08 实测，试了 6 次才成）：
#   1. `indexer.ignore` 在 pi-context-engine 里**不是 glob**，是按段名精确匹配
#      （pipeline.ts:176 `ignoreSet.has(seg)`）。写 `account_pool_pi/**` 完全无效。
#   2. `.cceignore` 才是 pattern 匹配，但 `pi -p` 会话里 `ctx.cwd` 与 `process.cwd()`
#      不一致，配置加载路径会错，实测仍把噪音目录全索引进去了。
#   3. 唯一可靠的：把噪音目录**物理移出项目树**再建索引，建完移回。
#
# 用法：
#   bash reindex-clean.sh                 # 重建当前 git 根的项目索引
#   bash reindex-clean.sh --dir /path     # 指定项目
#   bash reindex-clean.sh --no-restore    # 建完不自动移回（自己手动移）
set -uo pipefail

DIR=""
RESTORE=1
while [ $# -gt 0 ]; do
	case "$1" in
		--dir) DIR="${2:-}"; shift 2 ;;
		--no-restore) RESTORE=0; shift ;;
		*) shift ;;
	esac
done
[ -z "$DIR" ] && DIR="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
DIR="$(cd "$DIR" && pwd)"

STASH="/root/.index-stash-reindex"
PCE_HOME="${HOME}/.pi-context-engine"
MODELS="${PCE_HOME}/models"

# 要临时移走的噪音目录：运行时数据、备份、附件、日志、测试产物
NOISE=(".pi" "account_pool_pi" "attachments" "artifacts" "dl" "logs" "tests" "sessions" ".fsprobe")

log() { printf '%s\n' "$*"; }

log "项目：$DIR"
log "临时存放：$STASH"

# ── 0. 前置检查：embedding 模型必须在本地（HF 在本机不可达） ──────────────
MODEL_DIR="${HOME}/.pi/agent/npm/node_modules/@huggingface/transformers/models/Xenova/bge-small-en-v1.5"
if [ ! -s "${MODEL_DIR}/onnx/model.onnx" ]; then
	log ""
	log "✗ 本地 embedding 模型缺失：${MODEL_DIR}/onnx/model.onnx"
	log "  先跑：bash $(dirname "$0")/install-embedding-model.sh"
	exit 1
fi
log "✓ 本地模型就绪（$(du -h "${MODEL_DIR}/onnx/model.onnx" | cut -f1)）"

# ── 1. 移走噪音目录 ────────────────────────────────────────────────
mkdir -p "$STASH"
MOVED=()
for n in "${NOISE[@]}"; do
	src="${DIR}/${n}"
	[ -e "$src" ] || continue
	dst="${STASH}/${n}"
	rm -rf "$dst"
	if mv "$src" "$dst" 2>/dev/null; then
		MOVED+=("$n")
	else
		log "  ! 移不动：$n（跳过）"
	fi
done
log "移出 ${#MOVED[@]} 个噪音目录：${MOVED[*]:-无}"

restore() {
	[ "$RESTORE" = "1" ] || { log "（--no-restore：留在 $STASH）"; return; }
	local back=0
	for n in "${MOVED[@]:-}"; do
		local src="${STASH}/${n}" dst="${DIR}/${n}"
		[ -e "$src" ] || continue
		if [ -e "$dst" ]; then
			# 目标已存在（索引期间新产生的），逐项合并，不覆盖
			for item in "$src"/* "$src"/.[!.]*; do
				[ -e "$item" ] || continue
				local base; base="$(basename "$item")"
				[ -e "${dst}/${base}" ] || mv "$item" "${dst}/${base}" 2>/dev/null
			done
			rm -rf "$src" 2>/dev/null
		else
			mv "$src" "$dst" 2>/dev/null
		fi
		back=$((back + 1))
	done
	log "已移回 ${back} 个目录"
}
trap restore EXIT INT TERM

# ── 2. 删掉旧索引 + 重建 ──────────────────────────────────────────
PROJ_KEY="$(basename "$DIR")"
log "清空索引：${PCE_HOME}/projects/${PROJ_KEY}-*"
rm -rf "${PCE_HOME}"/projects/"${PROJ_KEY}"-* 2>/dev/null

log "开始建索引（后台，日志 /tmp/reindex-clean.log）…"
( cd "$DIR" && PCE_EMBED_BACKEND=local setsid timeout 1800 pi -p --no-session "/context-index" ) \
	> /tmp/reindex-clean.log 2>&1
RC=$?

log "索引进程退出码：$RC"
tail -5 /tmp/reindex-clean.log 2>/dev/null

# ── 3. 报告结果 ──────────────────────────────────────────────────
IDX_DIR="$(find "${PCE_HOME}/projects" -maxdepth 1 -type d -name "${PROJ_KEY}-*" 2>/dev/null | head -1)"
if [ -n "$IDX_DIR" ] && [ -f "${IDX_DIR}/manifest.json" ]; then
	node -e '
		const fs = require("node:fs");
		const m = JSON.parse(fs.readFileSync(process.argv[1] + "/manifest.json", "utf8"));
		const files = Object.keys(m.files || {});
		const noise = files.filter((k) => /account_pool_pi|\.bak|attachments|^\.pi\/|^logs\/|^tests\//.test(k));
		console.log(`文件 ${files.length} 个 | 噪音 ${noise.length} 个 | 模型 ${m.embedding_model}`);
		if (noise.length) { console.log("噪音样本："); noise.slice(0, 5).forEach((n) => console.log("  " + n)); }
	' "$IDX_DIR"
else
	log "✗ 没找到索引目录"
fi
