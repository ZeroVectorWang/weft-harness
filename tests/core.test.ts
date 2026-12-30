import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveInsideWorkspace, evaluateToolPolicy, isReadOnlyCommand, suggestRememberPrefixes } from "../src/core/policy.js";
import { buildContext } from "../src/core/context.js";
import { completionProblems, createInitialState, reduceToolResult } from "../src/core/state.js";
import { runHarness } from "../src/core/harness.js";
import { loadConfig } from "../src/core/config.js";
import { ToolRegistry } from "../src/tools/registry.js";
import type { ModelAdapter } from "../src/core/types.js";
import { DEMO_VERIFIER } from "../src/model/mock.js";

async function config() {
  return loadConfig(path.resolve("config/harness.json"));
}

test("路径策略限制工作区并保护敏感文件", async () => {
  const cfg = await config();
  const root = await mkdtemp(path.join(os.tmpdir(), "harness-policy-"));
  assert.throws(() => resolveInsideWorkspace(root, "../outside.txt"));
  assert.equal(evaluateToolPolicy("write_file", { path: "../outside.txt" }, cfg, root).action, "deny");
  assert.equal(evaluateToolPolicy("read_file", { path: ".env" }, cfg, root).action, "deny");
  assert.equal(evaluateToolPolicy("run_command", { command: "node verify.js" }, cfg, root).action, "allow");
  assert.equal(evaluateToolPolicy("run_command", { command: "whoami" }, cfg, root).action, "ask");
  assert.equal(evaluateToolPolicy("run_command", { command: "rm -rf /" }, cfg, root).action, "deny");
});

test("验证门禁识别未完成计划、未验证和验证后修改", () => {
  const state = createInitialState();
  assert.ok(completionProblems(state, true, true).length >= 2);
  reduceToolResult(state, "update_plan", {
    ok: true,
    output: { items: [{ id: "1", title: "完成", status: "done" }] },
  });
  assert.ok(completionProblems(state, true, true).some((p) => p.includes("verify")));
  reduceToolResult(state, "verify", {
    ok: true,
    output: { ok: true, command: "test", exitCode: 0, stdout: "ok", stderr: "" },
  });
  assert.equal(completionProblems(state, true, true).length, 0);
  reduceToolResult(state, "write_file", { ok: true, output: { path: "a.txt" }, mutated: true });
  assert.ok(completionProblems(state, true, true).some((p) => p.includes("已失效")));
});

test("上下文超预算时压缩旧工具结果而不是丢失当前任务", async () => {
  const cfg = await config();
  cfg.maxContextChars = 4000;
  const history = [
    { role: "user", content: "原始目标" },
    ...Array.from({ length: 20 }, (_, i) => ({
      role: "tool",
      tool_call_id: String(i),
      content: "x".repeat(3000),
    })),
  ];
  const context = buildContext(cfg.systemPrompt, history, createInitialState(), cfg);
  assert.ok(JSON.stringify(context).length < JSON.stringify([cfg.systemPrompt, ...history]).length);
  assert.ok(context.some((m) => m.content === "原始目标"));
});

test("精确补丁遇到歧义时不修改原文件", async () => {
  const cfg = await config();
  const workspace = await mkdtemp(path.join(os.tmpdir(), "harness-patch-"));
  const file = path.join(workspace, "a.txt");
  await writeFile(file, "foo\nfoo\n", "utf8");
  const registry = new ToolRegistry(workspace, cfg);
  const result = await registry.execute("apply_patch", { path: "a.txt", oldText: "foo", newText: "bar" });
  assert.equal(result.ok, false);
  assert.equal(await readFile(file, "utf8"), "foo\nfoo\n");
});

test("离线模拟完整跑通失败、修正、独立验证和事件落盘", async () => {
  const cfg = await config();
  const workspace = await mkdtemp(path.join(os.tmpdir(), "harness-e2e-"));
  const types: string[] = [];
  const outcome = await runHarness(
    {
      id: `test-${Date.now()}`,
      task: "创建 solution.txt，使其内容精确为 Hello Harness，并通过独立 verify 验收",
      mode: "mock",
      workspace,
      config: cfg,
      approve: async () => true,
    },
    { onEvent: (event) => types.push(event.type) },
  );
  assert.equal(outcome.status, "completed");
  assert.equal(await readFile(path.join(workspace, "solution.txt"), "utf8"), "Hello Harness");
  assert.ok(types.includes("context.built"));
  assert.ok(types.includes("policy.checked"));
  assert.ok(types.includes("run.completed"));
  assert.equal(outcome.state.verification?.ok, true);
  assert.equal(outcome.state.verifiedMutationVersion, outcome.state.mutationVersion);
});

test("模型提前宣布完成时，循环门禁会把拒绝原因回喂给模型", async () => {
  const cfg = await config();
  cfg.requirePlan = false;
  const model: ModelAdapter = {
    name: "premature-finisher-test",
    async complete(request) {
      const assistants = request.messages.filter((m) => m.role === "assistant").length;
      if (assistants === 0) {
        return { content: "我已经做完了", toolCalls: [], rawMessage: { role: "assistant", content: "我已经做完了" } };
      }
      if (assistants === 1) {
        return {
          content: null,
          toolCalls: [{ id: "v1", name: "verify", argumentsText: "{}" }],
          rawMessage: { role: "assistant", content: null, tool_calls: [{ id: "v1", type: "function", function: { name: "verify", arguments: "{}" } }] },
        };
      }
      return { content: "验证后完成", toolCalls: [], rawMessage: { role: "assistant", content: "验证后完成" } };
    },
  };
  const workspace = await mkdtemp(path.join(os.tmpdir(), "harness-gate-"));
  await writeFile(path.join(workspace, "solution.txt"), "Hello Harness", "utf8");
  await writeFile(path.join(workspace, "verify.js"), DEMO_VERIFIER, "utf8");
  const outcome = await runHarness(
    { id: `gate-${Date.now()}`, task: "测试完成门禁", mode: "real", workspace, config: cfg, approve: async () => true },
    { createModel: () => model },
  );
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.state.verification?.ok, true);
});

test("非白名单命令经用户拒绝后不执行，但把拒绝结果交还模型", async () => {
  const cfg = await config();
  cfg.requirePlan = false;
  cfg.requireVerification = false;
  let approvalCalled = false;
  const model: ModelAdapter = {
    name: "command-test",
    async complete(request) {
      const assistants = request.messages.filter((m) => m.role === "assistant").length;
      if (assistants === 0) {
        return {
          content: null,
          toolCalls: [{ id: "c1", name: "run_command", argumentsText: JSON.stringify({ command: "whoami" }) }],
          rawMessage: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "whoami" }) } }] },
        };
      }
      return { content: "已知操作被拒绝", toolCalls: [], rawMessage: { role: "assistant", content: "已知操作被拒绝" } };
    },
  };
  const workspace = await mkdtemp(path.join(os.tmpdir(), "harness-approval-"));
  const outcome = await runHarness(
    {
      id: `approval-${Date.now()}`,
      task: "测试审批拒绝",
      mode: "real",
      workspace,
      config: cfg,
      approve: async () => { approvalCalled = true; return false; },
    },
    { createModel: () => model },
  );
  assert.equal(approvalCalled, true);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.summary, "已知操作被拒绝");
});

test("模拟模型并行工具调用拥有唯一 toolCallId", async () => {
  const { MockModelAdapter } = await import("../src/model/mock.js");
  const model = new MockModelAdapter();
  const messages: any[] = [{ role: "user", content: "test" }];
  const seen = new Set<string>();
  for (let turn = 0; turn < 6; turn++) {
    const res = await model.complete({ messages, tools: [], signal: new AbortController().signal });
    messages.push(res.rawMessage);
    for (const tc of res.toolCalls) {
      assert.equal(seen.has(tc.id), false, `重复 toolCallId: ${tc.id}`);
      seen.add(tc.id);
      messages.push({ role: "tool", tool_call_id: tc.id, content: "{}" });
    }
  }
  assert.ok(seen.size >= 7);
});

test("模型管理支持增删改、迁移旧配置且不将 API Key 写入主配置", async () => {
  const { ModelStore } = await import("../src/core/model-store.js");
  const { loadConfig: loadCfg } = await import("../src/core/config.js");
  const dir = await mkdtemp(path.join(os.tmpdir(), "weft-models-"));
  const configFile = path.join(dir, "harness.json");
  const raw = JSON.parse(await readFile(path.resolve("config/harness.json"), "utf8"));
  await writeFile(configFile, JSON.stringify(raw), "utf8");

  let cfg = await loadCfg(configFile);
  assert.equal(cfg.models.length, 1, "旧单模型配置应自动迁移为模型列表");

  const store = new ModelStore(configFile, () => cfg, (next) => { cfg = next; });
  await store.init();
  const added = await store.add({
    label: "测试模型 A",
    model: "test-model-a",
    baseUrl: "https://example.com/v1/",
    apiKey: "sk-secret-do-not-leak",
  });
  assert.equal(added.baseUrl, "https://example.com/v1");
  assert.equal(added.hasKey, true);
  assert.equal(cfg.activeModelId, added.id);

  const rawText = await readFile(configFile, "utf8");
  assert.ok(!rawText.includes("sk-secret-do-not-leak"), "主配置文件不得包含明文 API Key");
  assert.equal(cfg.model.model, "test-model-a", "默认模型变更后兼容镜像应同步");

  const resolvedKey = await store.resolveKey(cfg.models.find((m) => m.id === added.id)!);
  assert.equal(resolvedKey, "sk-secret-do-not-leak");

  const list = await store.list();
  assert.ok(!JSON.stringify(list).includes("sk-secret-do-not-leak"), "列表接口不得返回明文 API Key");

  const firstId = cfg.models[0].id;
  await store.setActive(firstId);
  assert.equal(cfg.activeModelId, firstId);
  await store.remove(firstId);
  assert.equal(cfg.models.some((m) => m.id === firstId), false);
  assert.equal(cfg.activeModelId, added.id, "删除默认模型后应回退到剩余模型");

  await store.update(added.id, { label: "新名字", model: "test-model-a", baseUrl: "https://example.com/v1", clearKey: true });
  assert.equal((await store.list()).models.find((m) => m.id === added.id)?.hasKey, false);
});

test("复合命令逐段检查，写重定向、破坏性命令与裸解释器不会被宽泛前缀放行", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "weft-pol-"));
  const cfg = await loadConfig(path.resolve("config/harness.json"));
  assert.equal(evaluateToolPolicy("run_command", { command: "dir && pwd" }, cfg, workspace).action, "allow");
  assert.equal(evaluateToolPolicy("run_command", { command: "dir && del /f x" }, cfg, workspace).action, "ask");
  assert.equal(evaluateToolPolicy("run_command", { command: "echo hello > out.txt" }, cfg, workspace).action, "ask");
  assert.equal(evaluateToolPolicy("run_command", { command: "dirx /s" }, { ...cfg, autoAllowCommandPrefixes: ["dir"] }, workspace).action, "ask");
  assert.equal(evaluateToolPolicy("run_command", { command: "node evil.js" }, { ...cfg, autoAllowCommandPrefixes: ["node"] }, workspace).action, "allow");
  assert.deepEqual(suggestRememberPrefixes("node build.js"), ["node build.js"]);
  assert.equal(evaluateToolPolicy("run_command", { command: "node verify.js" }, { ...cfg, autoAllowCommandPrefixes: ["node"] }, workspace).action, "allow");
});

test("运行期会话白名单按引用实时生效，只读命令不影响修改版本计数", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "weft-rt-"));
  const cfg = await loadConfig(path.resolve("config/harness.json"));
  cfg.autoAllowCommandPrefixes = [];
  const runtimePrefixes: string[] = [];
  assert.equal(evaluateToolPolicy("run_command", { command: "mytool --list" }, cfg, workspace, runtimePrefixes).action, "ask");
  runtimePrefixes.push("mytool");
  assert.equal(evaluateToolPolicy("run_command", { command: "mytool --list" }, cfg, workspace, runtimePrefixes).action, "allow");

  assert.equal(isReadOnlyCommand("dir && type a.txt"), true);
  assert.equal(isReadOnlyCommand("dir && del a.txt"), false);
  assert.equal(isReadOnlyCommand("echo x > a.txt"), false);

  const registry = new ToolRegistry(workspace, cfg);
  const gbkRes = await registry.execute("run_command", { command: `node -e "process.stdout.write(Buffer.from([0xd6,0xd0,0xce,0xc4]))"` });
  assert.equal((gbkRes.output as { stdout: string }).stdout.includes("中文"), true);
});
