/**
 * 加载 pi-compound 验证补丁没有语法/作用域错误。
 * 用 jiti + 模块别名（Pi 运行时就是这么映射 @mariozechner/* 的）。
 */
import { createRequire } from "node:module";

const require_ = createRequire("/opt/pi/node_modules/");
const { createJiti } = require_("/opt/pi/node_modules/jiti/lib/jiti.cjs");

const target = "/root/.pi/agent/npm/node_modules/pi-compound/src/index.ts";
const jiti = createJiti(target, {
	interopDefault: true,
	alias: {
		"@mariozechner/pi-ai": "/opt/pi/node_modules/@earendil-works/pi-ai/dist/index.js",
		"@mariozechner/pi-coding-agent": "/opt/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
		"@mariozechner/pi-tui": "/opt/pi/node_modules/@earendil-works/pi-tui/dist/index.js",
		yaml: "/root/.pi/agent/npm/node_modules/yaml/dist/index.js",
	},
});

try {
	const mod = await jiti.import(target);
	const fn = typeof mod.default === "function";
	console.log(`✅ 加载成功 · default 是函数: ${fn}`);
} catch (error) {
	const message = String(error?.message ?? error);
	if (/is not defined|SyntaxError|Unexpected token/.test(message)) {
		console.log(`❌ 代码错误：${message.slice(0, 240)}`);
		process.exit(1);
	}
	console.log(`⚠️ 非代码问题（依赖/运行时）：${message.slice(0, 200)}`);
}
