import { createServer, type Server } from "node:http";
import { readFile, readdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { loadConfig, saveConfig, normalizeConfig } from "./core/config.js";
import { suggestRememberPrefixes } from "./core/policy.js";
import type { HarnessConfig } from "./core/types.js";
import { ModelStore, type SecretCodec } from "./core/model-store.js";
import { RunManager } from "./run-manager.js";

export interface ServerOptions {
  rootDir: string;
  configFile?: string;
  publicFile?: string;
  port?: number;
  secretCodec?: SecretCodec;
}

export async function startHarnessServer(options: ServerOptions): Promise<{ server: Server; port: number }> {
  const configFile = options.configFile ?? path.join(options.rootDir, "config", "harness.json");
  const publicFile = options.publicFile ?? path.join(options.rootDir, "src", "web", "public", "index.html");
  let config = await loadConfig(configFile);
  const modelStore = new ModelStore(
    configFile,
    () => config,
    (next) => { config = next; },
    options.secretCodec,
  );
  await modelStore.init();
  const manager = new RunManager(() => config, options.rootDir, async (modelId) => {
    const profile = await modelStore.resolveProfile(modelId);
    const apiKey = await modelStore.resolveKey(profile);
    return { profile, apiKey };
  });

  const readBody = async (request: import("node:http").IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 2_000_000) throw new Error("请求体过大");
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };

  const sendJson = (response: import("node:http").ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  };

  const publicRun = (run: NonNullable<ReturnType<RunManager["get"]>>) => ({
    id: run.id,
    task: run.task,
    mode: run.mode,
    status: run.status,
    startedAt: run.startedAt,
    events: run.events,
    pendingApproval: run.pendingApproval,
    state: run.state,
    summary: run.summary,
    workspace: run.workspace,
    modelId: run.modelId,
    modelName: run.modelName,
    sessionAutoAllowPrefixes: run.autoAllowPrefixes,
  });

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (request.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = await readFile(publicFile, "utf8");
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        response.end(html);
        return;
      }
      if (request.method === "GET" && pathname === "/api/health") {
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && pathname === "/api/config") {
        sendJson(response, 200, config);
        return;
      }
      if (request.method === "PUT" && pathname === "/api/config") {
        const body = (await readBody(request)) as unknown as HarnessConfig;
        if (!Array.isArray(body.models)) {
          body.models = config.models;
          body.activeModelId = config.activeModelId;
        }
        const next = normalizeConfig(body);
        await saveConfig(configFile, next);
        config = next;
        sendJson(response, 200, { ok: true, config });
        return;
      }

      if (request.method === "GET" && pathname === "/api/models") {
        sendJson(response, 200, await modelStore.list());
        return;
      }
      if (request.method === "POST" && pathname === "/api/models") {
        const created = await modelStore.add(await readBody(request));
        sendJson(response, 201, { model: created, config });
        return;
      }
      if (request.method === "POST" && pathname === "/api/models/active") {
        const body = await readBody(request);
        await modelStore.setActive(String(body.id ?? ""));
        sendJson(response, 200, { ...(await modelStore.list()), config });
        return;
      }
      if (request.method === "POST" && pathname === "/api/models/test") {
        const result = await modelStore.testConnection(await readBody(request));
        sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && pathname === "/api/models/discover") {
        const ids = await modelStore.fetchRemoteModels(await readBody(request));
        sendJson(response, 200, { models: ids });
        return;
      }
      const modelMatch = pathname.match(/^\/api\/models\/([^/]+)$/);
      if (modelMatch && request.method === "PUT") {
        const updated = await modelStore.update(decodeURIComponent(modelMatch[1]), await readBody(request));
        sendJson(response, 200, { model: updated, config });
        return;
      }
      if (modelMatch && request.method === "DELETE") {
        await modelStore.remove(decodeURIComponent(modelMatch[1]));
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && pathname === "/api/runs") {
        sendJson(response, 200, manager.list());
        return;
      }
      if (request.method === "POST" && pathname === "/api/runs") {
        const body = await readBody(request);
        const run = manager.start({
          task: String(body.task ?? ""),
          mode: body.mode === "mock" ? "mock" : "real",
          workspace: body.workspace ? String(body.workspace) : undefined,
          modelId: body.modelId ? String(body.modelId) : undefined,
        });
        sendJson(response, 201, publicRun(run));
        return;
      }

      const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (request.method === "GET" && runMatch) {
        const run = manager.get(runMatch[1]);
        if (!run) return sendJson(response, 404, { error: "任务不存在" });
        sendJson(response, 200, publicRun(run));
        return;
      }
      const stopMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stop$/);
      if (request.method === "POST" && stopMatch) {
        sendJson(response, 200, { ok: manager.stop(stopMatch[1]) });
        return;
      }
      const filesMatch = pathname.match(/^\/api\/runs\/([^/]+)\/files$/);
      if (request.method === "GET" && filesMatch) {
        const run = manager.get(filesMatch[1]);
        if (!run) return sendJson(response, 404, { error: "任务不存在" });
        const entries: { path: string; type: "file" | "dir"; size?: number }[] = [];
        const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
          if (depth > 3 || entries.length >= 250) return;
          const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const child of children) {
            if (child.name === "node_modules" || child.name === ".git" || child.name.startsWith(".env")) continue;
            const childRel = rel ? `${rel}/${child.name}` : child.name;
            const full = path.join(dir, child.name);
            if (child.isDirectory()) {
              entries.push({ path: childRel, type: "dir" });
              await walk(full, childRel, depth + 1);
            } else if (child.isFile()) {
              const info = await stat(full).catch(() => null);
              entries.push({ path: childRel, type: "file", size: info?.size ?? 0 });
            }
            if (entries.length >= 250) break;
          }
        };
        await walk(run.workspace, "", 0);
        sendJson(response, 200, { workspace: run.workspace, entries });
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/runs\/([^/]+)\/approvals\/([^/]+)$/);
      if (request.method === "POST" && approvalMatch) {
        const body = await readBody(request);
        const approved = Boolean(body.approved);
        const targetRun = manager.get(approvalMatch[1]);
        let prefixes: string[] = [];
        if (approved && body.remember && targetRun?.pendingApproval) {
          const cmd = String(targetRun.pendingApproval.args?.command ?? "");
          prefixes = cmd ? suggestRememberPrefixes(cmd) : [];
        }
        const ok = manager.decideApproval(approvalMatch[1], approvalMatch[2], approved, prefixes);
        if (ok && approved && body.remember && body.rememberScope === "global" && prefixes.length) {
          const merged = [...new Set([...(config.autoAllowCommandPrefixes ?? []), ...prefixes])];
          const next = { ...config, autoAllowCommandPrefixes: merged };
          await saveConfig(configFile, next);
          config = next;
        }
        sendJson(response, ok ? 200 : 409, { ok, rememberedPrefixes: prefixes });
        return;
      }
      sendJson(response, 404, { error: "接口不存在" });
    } catch (error) {
      sendJson(response, 400, { error: (error as Error).message });
    }
  });

  const requestedPort = options.port ?? Number(process.env.HARNESS_PORT ?? 4310);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : requestedPort;
  return { server, port: actualPort };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const root = process.cwd();
  const { port } = await startHarnessServer({ rootDir: root });
  console.log(`Weft (织纬): http://127.0.0.1:${port}`);
}
