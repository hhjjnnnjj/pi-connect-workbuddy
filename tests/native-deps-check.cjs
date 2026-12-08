/**
 * 原生模块加载探针：pi-context-engine 的关键依赖能不能在这台 Android arm64 上跑起来。
 * 只 require，不建索引，几秒钟出结果。
 */
const NM = "/root/.pi/agent/npm/node_modules";

const targets = [
	["better-sqlite3", () => require(`${NM}/better-sqlite3`)],
	["sqlite-vec", () => require(`${NM}/sqlite-vec`)],
	["web-tree-sitter", () => require(`${NM}/web-tree-sitter`)],
	["onnxruntime-node", () => require(`${NM}/onnxruntime-node`)],
];

let failed = 0;
for (const [name, load] of targets) {
	try {
		const mod = load();
		const exportCount = Object.keys(mod ?? {}).length;
		console.log(`✅ ${name}  loaded（导出 ${exportCount} 项）`);
	} catch (error) {
		failed += 1;
		const first = String(error?.message ?? error).split("\n")[0].slice(0, 120);
		console.log(`❌ ${name}  ${first}`);
	}
}

/* better-sqlite3 单独做一次真实建库测试，require 成功不代表能用 */
try {
	const Database = require(`${NM}/better-sqlite3`);
	const db = new Database(":memory:");
	db.exec("create table t(x); insert into t values (1),(2);");
	const row = db.prepare("select count(*) c from t").get();
	db.close();
	console.log(`✅ better-sqlite3 建库查询 ok（rows=${row.c}）`);
} catch (error) {
	failed += 1;
	console.log(`❌ better-sqlite3 建库失败：${String(error?.message ?? error).split("\n")[0].slice(0, 120)}`);
}

console.log(failed === 0 ? "\n全部可用" : `\n${failed} 项不可用`);
process.exit(failed === 0 ? 0 : 1);
