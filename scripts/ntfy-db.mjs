/**
 * 读 ntfy Android 的本地数据库，看订阅的 instant 设置。
 * 用法：node ntfy-db.mjs [inspect|set-instant <topic> <0|1>]
 *
 * App 的库在 /data/data/io.heckel.ntfy/databases/AppDatabase（含 -wal）。
 * 容器读不到，所以配合 android_shizuku 先 cp 到 /sdcard/ntfyfix/ 再跑本脚本。
 */
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, unlinkSync } from "node:fs";

const SRC = "/sdcard/ntfyfix";
const LOCAL = "/tmp/ntfy.db";

function openLocal() {
	copyFileSync(`${SRC}/AppDatabase`, LOCAL);
	for (const suffix of ["-wal", "-shm"]) {
		if (existsSync(`${SRC}/AppDatabase${suffix}`)) copyFileSync(`${SRC}/AppDatabase${suffix}`, `${LOCAL}${suffix}`);
	}
	return new DatabaseSync(LOCAL);
}

const [action = "inspect", topic, value] = process.argv.slice(2);
const db = openLocal();

if (action === "inspect") {
	const tables = db.prepare("select name from sqlite_master where type = 'table'").all();
	console.log("表:", tables.map((row) => row.name).join(", "));
	const columns = db.prepare("PRAGMA table_info(subscription)").all();
	console.log("\nsubscription 列:", columns.map((column) => `${column.name}(${column.type})`).join(", "));
	const rows = db.prepare("select * from subscription").all();
	console.log(`\n订阅 ${rows.length} 条:`);
	for (const row of rows) {
		const pick = {};
		for (const key of ["id", "baseUrl", "topic", "instant", "mutedUntil", "minPriority", "upBaseUrl", "lastNotificationId"]) {
			if (row[key] !== undefined) pick[key] = row[key];
		}
		console.log("  ", JSON.stringify(pick));
	}
	const last = db.prepare("select count(*) as n from notification limit 1").get();
	console.log("\nnotification 表行数:", last?.n ?? "无此表");
} else if (action === "set-instant") {
	if (!topic || (value !== "0" && value !== "1")) {
		console.error("用法：node ntfy-db.mjs set-instant <topic> <0|1>");
		process.exit(2);
	}
	const result = db.prepare("update subscription set instant = ? where topic = ?").run(Number(value), topic);
	console.log(`更新 ${result.changes} 行：topic=${topic} instant=${value}`);
	/* 关键：把 WAL 合进主库再写回。
	   否则手机侧还留着旧 -wal，App 启动重放它就把 update 覆盖回去了（实测踩过）。 */
	try {
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	} catch (error) {
		console.log(`checkpoint 失败（继续）：${String(error).slice(0, 80)}`);
	}
	db.close();
	const verify = new DatabaseSync(LOCAL, { readOnly: true });
	const check = verify.prepare("select instant from subscription where topic = ?").get(topic);
	verify.close();
	console.log("本地库复查 instant =", check?.instant);
	copyFileSync(LOCAL, `${SRC}/AppDatabase`);
	/* 写回时把旧 wal/shm 删掉，不能留 */
	for (const stale of ["-wal", "-shm"]) {
		try {
			if (existsSync(`${SRC}/AppDatabase${stale}`)) unlinkSync(`${SRC}/AppDatabase${stale}`);
		} catch {
			/* 删不掉就算了 */
		}
	}
	console.log("已写回", `${SRC}/AppDatabase`, "（单文件，无 wal）");
} else {
	console.error("未知动作:", action);
	process.exit(2);
}
