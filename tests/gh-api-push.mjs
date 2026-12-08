/**
 * 用 GitHub REST 的 git-data API 把本地仓库当前工作区推成一个提交。
 *
 * 为什么不用 `git push`：这台机器上 github.com 的 git smart-http 被中间层拦成
 * `400 Bad request`（0.4 秒就返回，不是超时），而 `api.github.com` 带 token 是通的。
 * 所以推代码只能走 API：blob → tree → commit → ref。
 *
 * 用法：
 *   node gh-api-push.mjs <本地仓库路径> <owner/repo> [--branch main] [--message "…"] [--dry]
 *
 * 前提：`gh auth login` 过，且当前 active 账号对该仓库有 push 权限。
 * 行为：仓库不存在就建（私有）；存在就在当前分支头上追加一个提交。
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < argv.length; i++) {
	if (argv[i].startsWith("--")) {
		const key = argv[i].slice(2);
		const next = argv[i + 1];
		if (next !== undefined && !next.startsWith("--")) {
			flags.set(key, next);
			i++;
		} else flags.set(key, true);
	} else positional.push(argv[i]);
}

const [repoPath, slug] = positional;
if (!repoPath || !slug) {
	console.error("用法：node gh-api-push.mjs <本地仓库路径> <owner/repo> [--branch main] [--message 提交说明] [--dry]");
	process.exit(2);
}
const branch = String(flags.get("branch") ?? "main");
const dry = flags.has("dry");
/* 默认私有；--public 才建公开仓库 */
const makePublic = flags.has("public");

/** 调 gh api，body 走 stdin，避免命令行长度与转义问题 */
function api(method, path, body) {
	const args = ["api", "--method", method, path];
	if (body !== undefined) args.push("--input", "-");
	const result = execFileSync("gh", args, {
		encoding: "utf8",
		input: body === undefined ? undefined : JSON.stringify(body),
		maxBuffer: 64 * 1024 * 1024,
	});
	return result.trim() === "" ? {} : JSON.parse(result);
}

function git(args) {
	return execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/* 1) 仓库在不在 */
let exists = true;
try {
	api("GET", `repos/${slug}`);
} catch {
	exists = false;
}

const login = JSON.parse(execFileSync("gh", ["api", "user"], { encoding: "utf8" })).login;
console.log(`账号 ${login} → ${slug}（${exists ? "已存在" : "将新建私有仓库"}），分支 ${branch}`);

/* 1.5) 不存在就建：默认私有，描述取 package.json */
let repoInfo = null;
if (!exists) {
	const [owner, name] = slug.split("/");
	let description = "";
	try {
		description = JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")).description ?? "";
	} catch {
		/* 没有 package.json 就留空 */
	}
	if (owner === login) {
		repoInfo = api("POST", "user/repos", { name, description, private: !makePublic, auto_init: false });
	} else {
		repoInfo = api("POST", `orgs/${owner}/repos`, { name, description, private: !makePublic, auto_init: false });
	}
	console.log(`  已建仓库 ${repoInfo.html_url}（${repoInfo.private ? "private" : "public"}）`);
}

/* 2) 收集工作区文件：普通文件用 100644，符号链接用 120000（内容是链接目标） */
const files = git(["ls-files", "-z"]).split("\u0000").filter(Boolean);
console.log(`本地 ${files.length} 个文件`);

/*
 * 空仓库的 quirk：repo 没有首个提交时，POST /git/blobs 直接返回
 * 409 "Git Repository is empty"。所以先用 contents API 写一个引导文件把仓库变成
 * 「有历史」的状态，再走 blob → tree → commit。最终 tree 不含这个引导文件，它会自然消失。
 */
function ensureNotBare() {
	try {
		api("GET", `repos/${slug}/git/ref/heads/${branch}`);
		return;
	} catch {
		/* 空仓库，继续引导 */
	}
	try {
		api("PUT", `repos/${slug}/contents/.gitbootstrap`, {
			message: "chore: 初始化仓库",
			content: Buffer.from("bootstrap\n").toString("base64"),
			branch,
		});
		console.log("  已有空仓库：写了一个引导提交，正式内容会覆盖它");
	} catch (error) {
		console.log(`  引导提交失败（继续尝试）：${String(error.message).slice(0, 100)}`);
	}
}
if (!dry) ensureNotBare();

const treeEntries = [];
let skipped = 0;
for (const rel of files) {
	const full = join(repoPath, rel);
	let stat;
	try {
		stat = lstatSync(full);
	} catch {
		skipped++;
		continue;
	}
	let content;
	let mode = "100644";
	if (stat.isSymbolicLink()) {
		mode = "120000";
		content = Buffer.from(readlinkSync(full));
	} else if (stat.isFile()) {
		content = readFileSync(full);
		if (stat.mode & 0o111) mode = "100755";
	} else {
		skipped++;
		continue;
	}
	if (dry) {
		treeEntries.push({ path: rel, mode, type: "blob", sha: "(dry)" });
		continue;
	}
	const blob = api("POST", `repos/${slug}/git/blobs`, {
		content: content.toString("base64"),
		encoding: "base64",
	});
	treeEntries.push({ path: rel, mode, type: "blob", sha: blob.sha });
}
if (skipped > 0) console.log(`跳过 ${skipped} 个无法读取的条目`);

if (dry) {
	console.log("--dry：只列出将要推送的条目");
	for (const entry of treeEntries.slice(0, 30)) console.log(`  ${entry.mode} ${entry.path}`);
	process.exit(0);
}

/* 3) tree → commit → ref */
const tree = api("POST", `repos/${slug}/git/trees`, { tree: treeEntries });
const parentSha = (() => {
	try {
		return api("GET", `repos/${slug}/git/ref/heads/${branch}`).object.sha;
	} catch {
		return null;
	}
})();

const message =
	String(flags.get("message") ?? "") ||
	git(["log", "-1", "--pretty=%B"]).replace(/\n+$/, "") ||
	"sync from local worktree";

const commitBody = { message, tree: tree.sha };
if (parentSha !== null) commitBody.parents = [parentSha];
const commit = api("POST", `repos/${slug}/git/commits`, commitBody);

if (parentSha === null) {
	api("POST", `repos/${slug}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit.sha });
} else {
	/* 引导提交已存在时这里走 PATCH；先用 force 保证能覆盖 */
	api("PATCH", `repos/${slug}/git/refs/heads/${branch}`, { sha: commit.sha, force: true });
}

const info = api("GET", `repos/${slug}`);
if (info.private && makePublic) {
	try {
		api("PATCH", `repos/${slug}`, { private: false });
		console.log("  已改为 public");
	} catch (error) {
		console.log(`  改公开失败：${String(error.message).slice(0, 120)}`);
	}
}
console.log(`✓ 已推 ${commit.sha.slice(0, 7)} → ${info.html_url}/tree/${branch}`);
console.log(`  文件 ${treeEntries.length} 个，父提交 ${parentSha === null ? "无（首个提交）" : parentSha.slice(0, 7)}`);
console.log(`  可见性 ${info.private ? "private" : "public"}`);
