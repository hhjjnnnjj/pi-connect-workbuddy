#!/usr/bin/env bash
# 把 pi-context-engine 用的 embedding 模型手工灌进 transformers.js 的本地模型目录。
#
# 为什么要它：本机 huggingface.co 直连超时，hf-mirror.com 只返回 307 到
# /api/resolve-cache/...，而 transformers.js 不会跟这个跳转 → pi-context-engine 的
# /context-index 报 "fetch failed"，索引永远建不起来。
#
# 做法：从 hf-mirror 的 resolve-cache API 拿小文件（真 JSON），从它的 302 拿到
# us.aws.cdn.hf.co 签名直链下 ONNX 大模型，最后按 transformers.js 的 localModelPath
# 目录结构摆放（<modelId>/<filename>），这样它完全走本地、不发任何网络请求。
#
# 用法：bash install-embedding-model.sh [--force]
set -euo pipefail

MODEL="${MODEL:-Xenova/bge-small-en-v1.5}"
COMMIT="${COMMIT:-ea104dacec62c0de699686887e3f920caeb4f3e3}"
MIRROR="https://hf-mirror.com/api/resolve-cache/models/${MODEL}/${COMMIT}"
LOCAL_ROOT="${PCE_LOCAL_MODEL_ROOT:-/root/.pi/agent/npm/node_modules/@huggingface/transformers/models}"
DEST="${LOCAL_ROOT}/${MODEL}"
FORCE="${1:-}"

mkdir -p "$DEST/onnx"

echo "目标目录：$DEST"

fetch_small() {
  local file="$1"
  local out="${DEST}/${file}"
  if [ -s "$out" ] && [ "$FORCE" != "--force" ]; then
    echo "  ✓ $file 已存在（$(stat -c %s "$out") B），跳过"
    return 0
  fi
  mkdir -p "$(dirname "$out")"
  echo "  ↓ $file"
  curl -sS --fail --max-time 60 -o "$out" "${MIRROR}/${file}"
}

echo "== 1/2 小文件（config / tokenizer）=="
for f in config.json tokenizer.json tokenizer_config.json special_tokens_map.json; do
  fetch_small "$f"
done

echo "== 2/2 ONNX 模型（先取 302 签名直链）=="
ONNX="${DEST}/onnx/model.onnx"
if [ -s "$ONNX" ] && [ "$FORCE" != "--force" ]; then
  echo "  ✓ model.onnx 已存在（$(stat -c %s "$ONNX") B），跳过"
else
  LOC=$(curl -sS -D - -o /dev/null --max-time 30 "${MIRROR}/onnx/model.onnx" \
        | tr -d '\r' | awk 'tolower($1)=="location:" {print $2; exit}')
  if [ -z "$LOC" ]; then
    echo "  ✗ 拿不到 model.onnx 的直链" >&2
    exit 1
  fi
  echo "  ↓ model.onnx（签名直链，约 127MB）"
  curl -sS -L --fail --retry 2 --max-time 600 -o "$ONNX" "$LOC"
  # 基本校验：ONNX protobuf 一般以 0x08 开头，且体积合理
  SIZE=$(stat -c %s "$ONNX")
  if [ "$SIZE" -lt 1000000 ]; then
    echo "  ✗ model.onnx 太小（${SIZE} B），疑似下载失败" >&2
    exit 1
  fi
  echo "  ✓ model.onnx ${SIZE} B"
fi

echo
echo "== 完成 =="
find "$DEST" -type f -printf '  %s B  %p\n' | sort -k3
echo
echo "现在可以：(在 pi-connect-workbuddy 目录) pi -p --no-session '/context-index'"
