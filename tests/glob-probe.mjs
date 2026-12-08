/** 用 pi-context-engine 自己的 glob matcher 验证 ignore 规则 */
/* 找引擎里真正用的 glob 匹配函数 */
const fs = await import("node:fs");
const srcRoot = "/root/.pi/agent/npm/node_modules/pi-context-engine/src";
const candidates = [];
(function walk(d) {
	for (const e of fs.readdirSync(d, { withFileTypes: true })) {
		const q = d + "/" + e.name;
		if (e.isDirectory()) walk(q);
		else if (/\.ts$/.test(e.name)) {
			const t = fs.readFileSync(q, "utf8");
			if (/globToRegExp|minimatch|picomatch|isIgnored|shouldIgnore/.test(t)) candidates.push(q);
		}
	}
})(srcRoot);
console.log("含 glob 逻辑的文件:", candidates.map((c) => c.replace(srcRoot + "/", "")).join("\n  "));
