import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadConfig } from "./core/config.js";
import { runHarness } from "./core/harness.js";

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const command = process.argv[2] ?? "demo";
  const mode = command === "demo" ? "mock" : argValue("--mode") === "mock" ? "mock" : "real";
  const task = command === "demo"
    ? "创建 solution.txt，使其内容精确为 Hello Harness，并通过独立 verify 验收"
    : argValue("--task") ?? "在默认工作区创建 solution.txt，写入 Hello Harness，并通过 verify";
  const workspace = path.resolve(argValue("--workspace") ?? path.join("workspaces", mode === "mock" ? "demo" : randomUUID().slice(0, 8)));
  const config = await loadConfig(path.resolve("config/harness.json"));
  const autoApprove = process.argv.includes("--yes");
  const rl = autoApprove ? null : createInterface({ input: stdin, output: stdout });

  const outcome = await runHarness(
    {
      id: randomUUID().replace(/-/g, "").slice(0, 12),
      task,
      mode,
      workspace,
      config,
      approve: async (info) => {
        if (autoApprove) return true;
        if (!rl) return false;
        const answer = await rl.question(`\n需要审批：${info.toolName} ${JSON.stringify(info.args)}\n原因：${info.reason}\n允许吗？(y/N) `);
        return answer.trim().toLowerCase() === "y";
      },
    },
    {
      onEvent: (event) => {
        if (event.type === "model.responded") {
          const calls = (event.data.toolCalls as Array<{ name: string }>).map((c) => c.name).join(", ");
          console.log(`\n[模型] 工具调用：${calls || "无（准备结束）"}`);
        }
        if (event.type === "policy.checked") {
          console.log(`[策略] ${event.data.toolName} -> ${event.data.action}：${event.data.reason}`);
        }
        if (event.type === "tool.finished") {
          const result = event.data.result as { ok: boolean; error?: string };
          console.log(`[工具] ${event.data.toolName} -> ${result.ok ? "成功" : `失败：${result.error ?? "见输出"}`}`);
        }
        if (event.type === "verification.rejected") {
          console.log(`[门禁] 拒绝结束：${(event.data.problems as string[]).join(" ")}`);
        }
      },
    },
  );
  rl?.close();
  console.log(`\n结果：${outcome.status}\n${outcome.summary}\n工作区：${workspace}\n完整事件：${path.resolve("data/runs")}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
