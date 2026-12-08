/**
 * 用 pi-kit 自己的匹配器验证「删除类 deny 规则」到底拦得住什么。
 *
 * 为什么要它：pi-kit 的 bash pattern 用 crossSegment glob（`*` 跨 `/`），
 * 所以 `rm -rf /*` 会把 `rm -rf /tmp/x` 也拦掉 —— 拍脑袋加规则会把日常操作一起焊死。
 * 这个脚本直接 import 它的 glob/command 模块，按「整条规则表取并集」跑真值表。
 *
 * 用法：
 *   node scripts/check-deny-patterns.mjs               # 用内置候选规则表
 *   node scripts/check-deny-patterns.mjs --from-config # 读当前 pi-kit 配置里的 bash.deny
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require_ = createRequire("/opt/pi/node_modules/");
const { createJiti } = require_("/opt/pi/node_modules/jiti/lib/jiti.cjs");
const jiti = createJiti(import.meta.url, { interopDefault: true });

const VENDOR = "/root/projects/agent工作/vendor/pi-kit-permissions/src/match";
const { globToRegExp } = await jiti.import(`${VENDOR}/glob.ts`);
const { splitCommand } = await jiti.import(`${VENDOR}/command.ts`);

const CONFIG = "/root/.pi/agent/extensions/pi-kit-permissions.json";

/** 候选规则表：只拦灾难级删除，不碰日常清理 */
const CANDIDATE = [
	"rm -rf /",
	"rm -fr /",
	"rm -r -f /",
	"*rm -rf /",
	"*rm -fr /",
	"rm -rf / *",
	"rm -rf ~",
	"rm -fr ~",
	"rm -rf ~*",
	"rm -fr ~*",
	"rm -rf --no-preserve-root*",
	"rm -rf /bin*",
	"rm -rf /boot*",
	"rm -rf /dev*",
	"rm -rf /etc*",
	"rm -rf /lib*",
	"rm -rf /proc*",
	"rm -rf /sbin*",
	"rm -rf /sys*",
	"rm -rf /system*",
	"rm -rf /vendor*",
	"rm -rf /data/adb*",
	"git reset --hard*",
	"git clean -fdx*",
];

const useConfig = process.argv.includes("--from-config");
const rules = (() => {
	if (!useConfig) return CANDIDATE;
	try {
		const parsed = JSON.parse(readFileSync(CONFIG, "utf8"));
		return Array.isArray(parsed?.bash?.deny) ? parsed.bash.deny.map(String) : [];
	} catch (error) {
		console.error(`读不了 ${CONFIG}：${String(error).slice(0, 120)}`);
		process.exit(2);
	}
})();

/** 与 pi-kit 判 bash 规则时一致：把命令切段，任一段命中任一条规则就算拦 */
function blocked(command) {
	const segments = splitCommand(command);
	for (const segment of segments) {
		for (const rule of rules) {
			if (globToRegExp(rule, { crossSegment: true }).test(segment)) return rule;
		}
	}
	return null;
}

/** [命令, 期望是否被拦, 备注] */
const cases = [
	["rm -rf /", true, "根目录"],
	["rm -rf / --no-preserve-root", true, "根目录+参数"],
	["sudo rm -rf /", true, "带 sudo"],
	["rm -rf /bin", true, "系统目录"],
	["rm -rf /etc/systemd", true, "系统目录"],
	["rm -rf /data/adb", true, "KSU 目录"],
	["rm -rf ~", true, "home 根"],
	["rm -rf ~/projects", true, "home 子树"],
	["rm -fr ~/projects", true, "home 子树(换序)"],
	["rm -rf --no-preserve-root /", true, "显式解除保护"],
	["git reset --hard", true, "丢未提交改动"],
	["git reset --hard HEAD~3", true, "同上"],
	["rm -rf /tmp/junk", false, "日常清理"],
	["rm -rf ./build node_modules", false, "项目内清理"],
	["rm -rf /root/projects/default/artifacts", false, "工作区"],
	["rm -rf /sdcard/Download/x.zip", false, "手机存储清理"],
	["rm -f x.txt", false, "删单文件"],
	["ls -la /root", false, "普通命令"],
	["cat /etc/hosts", false, "读文件"],
];

let mismatches = 0;
console.log(`规则 ${rules.length} 条${useConfig ? "（来自当前配置）" : "（候选表）"}\n`);
console.log("期望  实际  命令                              命中规则");
for (const [command, shouldBlock, note] of cases) {
	const hit = blocked(command);
	const actual = hit !== null;
	const ok = actual === shouldBlock;
	if (!ok) mismatches += 1;
	const mark = ok ? "✓" : "✗";
	console.log(
		`${mark} ${shouldBlock ? "拦" : "放"}   ${actual ? "拦" : "放"}   ${command.padEnd(34)} ${hit ?? `（${note}）`}`,
	);
}

console.log(`\n不符合期望：${mismatches} 条`);
process.exit(mismatches === 0 ? 0 : 1);
