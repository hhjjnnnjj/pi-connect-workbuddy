/**
 * 验证 pi-context-engine 的 ignore 规则是否真的生效。
 * 直接调它的 loadConfigForProject + glob matcher，不靠猜。
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require_ = createRequire("/opt/pi/node_modules/");
const { createJiti } = require_("/opt/pi/node_modules/jiti/lib/jiti.cjs");
const jiti = createJiti(pathToFileURL(process.argv[1]).href, { interopDefault: true });

const cfg = await jiti.import("/root/.pi/agent/npm/node_modules/pi-context-engine/src/config.ts");
const config = cfg.loadConfigForProject("/root/projects/default");
console.log(`indexerIgnore 共 ${config.indexerIgnore.length} 条\n`);

/* 用与引擎一致的 crossSegment glob 语义：* 跨 / */
function matches(pattern, file) {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, ".*").replace(/\u0000/g, ".*");
	return new RegExp(`^${escaped}$`, "s").test(file);
}

const cases = [
	["account_pool_pi/lib/core.js", false],
	["account_pool_pi/data/account_pool.json.bak-before-purge-12080719", false],
	["attachments/duck_detector_report_PGFM10_20261127_035447-2.txt", false],
	["pi-connect-workbuddy/README.md", false],
	["pi-connect-workbuddy/extensions/workbuddy/bridge.ts", false],
	[".pi/tasks/foo.output", false],
];

for (const [file] of cases) {
	const ignored = config.indexerIgnore.some((pattern) => matches(pattern, file));
	console.log(`  ${ignored ? "忽略" : "保留"}  ${file}`);
}
