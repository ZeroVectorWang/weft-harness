/**
 * Weft 一键发布脚本（通过 GitHub REST / Git Data API 发布，不依赖 git push）
 *
 * 适用场景：本机 git push / github.com 直连受限，但 api.github.com 与 uploads.github.com 可达。
 *
 * 用法：
 *   set GH_TOKEN=ghp_你的token
 *   node scripts/publish-release.mjs 0.4.2 "本次更新说明"
 *
 * 说明：
 *   1. 更新 package.json 版本号，同步 package-lock.json，运行 npm test 与 electron-builder 打包；
 *   2. 本地生成 Git 提交，再通过 Git Data API 将完全一致的 tree/commit 推到远程 main；
 *   3. 创建 GitHub Release（tag 为 v<version>），上传 Setup.exe、latest.yml、blockmap 与 Portable.exe。
 *   Token 只从环境变量 GH_TOKEN 读取，切勿写进代码或提交进仓库。
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoFullName = "ZeroVectorWang/weft-harness";
const apiRoot = `https://api.github.com/repos/${repoFullName}`;
const token = process.env.GH_TOKEN;
if (!token) {
  console.error("请先设置环境变量 GH_TOKEN（需要 repo 权限）");
  process.exit(1);
}

const version = process.argv[2];
const notes = process.argv[3] || `Weft v${version} 例行更新`;
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("用法: node scripts/publish-release.mjs <x.y.z> [更新说明]");
  process.exit(1);
}
const tag = `v${version}`;
const run = (cmd) => execSync(cmd, { stdio: "inherit" });
const out = (cmd) => execSync(cmd, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 }).trim();

const headers = {
  Authorization: `Bearer ${token}`,
  "User-Agent": "weft-publish",
  Accept: "application/vnd.github+json",
};
async function api(p, method = "GET", body, rawHeaders = {}) {
  const res = await fetch(p.startsWith("http") ? p : apiRoot + p, {
    method,
    headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}), ...rawHeaders },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

console.log(`[1/5] 更新版本号至 ${version} 并同步锁文件`);
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
pkg.version = version;
fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
run("npm install --package-lock-only");

console.log("[2/5] 运行测试并打包 Windows 安装版与便携版");
run("npm test");
// 输出到全新目录，彻底避开旧 release/win-unpacked(.tmp) 被安全软件锁定或 trash 拦截导致的改名失败
const outDir = `build-out/out-${Date.now()}`;
run(`npx electron-builder --win nsis portable --x64 -c.directories.output=${outDir}`);
for (const f of fs.readdirSync(outDir)) {
  if (/\.(exe|yml)$/.test(f) || f.endsWith(".exe.blockmap")) {
    fs.copyFileSync(`${outDir}/${f}`, `release/${f}`);
  }
}

console.log("[3/5] 提交代码并通过 Git Data API 推送 main");
run(`git add package.json package-lock.json src electron config tests scripts README.md LICENSE`);
// 若工作区没有新变化则跳过新提交
const dirty = execSync("git status --porcelain").toString().trim();
if (dirty) run(`git commit -m "release: ${tag}"`);

const localSha = out("git rev-parse HEAD");
const parentSha = (() => {
  try { return out("git rev-parse HEAD~1"); } catch { return null; }
})();
const remoteMain = await api("/git/ref/heads/main").catch(() => null);
const effectiveParent = parentSha && remoteMain?.object?.sha === parentSha ? parentSha : (remoteMain?.object?.sha || null);

const raw = out("git cat-file commit HEAD");
const sep = raw.indexOf("\n\n");
const message = raw.slice(sep + 2);
const parseSig = (prefix) => {
  const line = raw.slice(0, sep).split("\n").find((l) => l.startsWith(prefix + " "));
  const m = line.slice(prefix.length + 1).match(/^(.*) <(.*)> (\d+) ([+-]\d{4})$/);
  const [, name, email, ts, tz] = m;
  const sign = tz[0] === "-" ? -1 : 1;
  const offMin = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
  const iso = new Date((Number(ts) + offMin * 60) * 1000).toISOString().slice(0, 19) + tz.slice(0, 3) + ":" + tz.slice(3, 5);
  return { name, email, date: iso };
};
const treeItems = [];
for (const line of out("git ls-tree -r HEAD").split("\n")) {
  const m = line.match(/^(\d+)\s+blob\s+([0-9a-f]+)\t(.+)$/);
  if (!m) continue;
  const [, mode, , filePath] = m;
  const content = execSync(`git show "HEAD:${filePath}"`, { maxBuffer: 20 * 1024 * 1024 });
  const blob = await api("/git/blobs", "POST", { content: content.toString("base64"), encoding: "base64" });
  treeItems.push({ path: filePath, mode, type: "blob", sha: blob.sha });
}
const tree = await api("/git/trees", "POST", { tree: treeItems });
const commit = await api("/git/commits", "POST", {
  message,
  tree: tree.sha,
  parents: effectiveParent ? [effectiveParent] : [],
  author: parseSig("author"),
  committer: parseSig("committer"),
});
if (!effectiveParent && commit.sha !== localSha) {
  throw new Error("根提交哈希不一致，拒绝强推");
}
await api("/git/refs/heads/main", "PATCH", { sha: commit.sha, force: false });
console.log(`main 已推送至 ${commit.sha}`);

console.log(`[4/5] 创建或更新 GitHub Release ${tag}`);
let rel;
const found = await fetch(`${apiRoot}/releases/tags/${tag}`, { headers });
if (found.status === 200) {
  rel = await found.json();
} else {
  rel = await api("/releases", "POST", {
    tag_name: tag,
    target_commitish: "main",
    name: `Weft 织纬 ${tag}`,
    body: notes,
    draft: false,
    prerelease: false,
  });
}

const setupName = `Weft-${version}-Setup-x64.exe`;
const portableName = `Weft-${version}-Portable-x64.exe`;
const files = [
  "release/latest.yml",
  `release/${setupName}`,
  `release/${setupName}.blockmap`,
  `release/${portableName}`,
];
for (const f of files) {
  if (!fs.existsSync(f)) continue;
  const name = path.basename(f);
  const old = (rel.assets || []).find((a) => a.name === name);
  if (old) await api(`/releases/assets/${old.id}`, "DELETE");
  const buf = fs.readFileSync(f);
  console.log(`  上传 ${name} (${(buf.length / 1048576).toFixed(1)} MB)...`);
  const r = await fetch(`https://uploads.github.com/repos/${repoFullName}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": name.endsWith(".yml") ? "text/yaml" : "application/octet-stream", "Content-Length": String(buf.length) },
    body: new Blob([buf]),
    signal: AbortSignal.timeout(480000),
  });
  const asset = await r.json();
  if (!r.ok) throw new Error(`上传失败 ${name}: ${JSON.stringify(asset)}`);
  console.log(`  完成，云端 state=${asset.state}`);
}

console.log(`[5/5] 发布成功：${rel.html_url}`);
