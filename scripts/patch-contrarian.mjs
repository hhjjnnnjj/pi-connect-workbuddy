/**
 * 重放 pi-contrarian 的本地补丁（幂等）。
 *
 * 症状：工具调用返回 "Contrarian finished without returning any text."
 * 根因：getPiInvocation 用 process.argv[1] 起子进程；本机 pi 跑在 SDK host 里，
 *   argv[1] = /opt/pi/sdk-host/host.bundle.mjs（不是 CLI），拿 node 去 spawn 它
 *   会立刻以 0 退出、不产生 --mode json 事件，表现为「成功但零输出」。
 * 修法：优先用真正的 pi 可执行文件（/opt/pi/bin/pi），可用 CONTRARIAN_PI_BIN 覆盖。
 *
 * 用法：node scripts/patch-contrarian.mjs
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";

const target =
	process.argv[2] ?? "/root/.pi/agent/npm/node_modules/@diegopetrucci/pi-contrarian/index.ts";

if (!existsSync(target)) {
	console.error(`✗ 找不到 ${target}`);
	process.exit(1);
}

const src = readFileSync(target, "utf8");
if (src.includes("本地补丁（2026-12-08）")) {
	console.log("补丁已在位，无需修改。");
	process.exit(0);
}

const anchor = "function getPiInvocation(args: string[]): { command: string; args: string[] } {";
if (!src.includes(anchor)) {
	console.error("✗ 找不到 getPiInvocation，版本可能变了，需要人工处理");
	process.exit(1);
}

const patched = src.replace(
	anchor,
	[
		anchor,
		"  /*",
		"   * 本地补丁（2026-12-08）：本机 pi 以 SDK host 方式运行，process.argv[1] 是",
		"   * /opt/pi/sdk-host/host.bundle.mjs —— 它不是 CLI，拿 node 去 spawn 它会立刻以 0 退出、",
		"   * 不产生任何 --mode json 事件，表现为「Contrarian finished without returning any text」。",
		"   * 所以这里优先用真正的 pi 可执行文件；可用 CONTRARIAN_PI_BIN 覆盖。",
		"   */",
		"  const piBin = process.env.CONTRARIAN_PI_BIN || \"/opt/pi/bin/pi\";",
		"  if (existsSync(piBin)) return { command: piBin, args };",
		"",
	].join("\n"),
);

copyFileSync(target, `${target}.pre-patch`);
writeFileSync(target, patched);
console.log("✓ 已打补丁：getPiInvocation 优先使用真正的 pi CLI");
console.log("  备份：" + target + ".pre-patch");
