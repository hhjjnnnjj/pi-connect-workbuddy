/** 用引擎自己的 ignorefile.matchesAny 验证 .cceignore 规则 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const require_ = createRequire("/opt/pi/node_modules/");
const { createJiti } = require_("/opt/pi/node_modules/jiti/lib/jiti.cjs");
const jiti = createJiti(pathToFileURL(process.argv[1]).href, { interopDefault: true });

const mod = await jiti.import("/root/.pi/agent/npm/node_modules/pi-context-engine/src/indexer/ignorefile.ts");
const pats = mod.loadIgnorePatterns("/root/projects/default");
console.log(`.cceignore 加载到 ${pats.length} 条\n`);

const cases = [
	["account_pool_pi/lib/core.js", false],
	["account_pool_pi/data/account_pool.json.bak-before-purge-12080719", false],
	["attachments/duck_detector_report_PGFM10_20261127_035447-2.txt", false],
	[".pi/tasks/foo.output", false],
	["pi-connect-workbuddy/README.md", false],
	["pi-connect-workbuddy/extensions/workbuddy/bridge.ts", false],
];
for (const [file] of cases) {
	console.log(`  ${mod.matchesAny(file, false, pats) ? "忽略" : "保留"}  ${file}`);
}
