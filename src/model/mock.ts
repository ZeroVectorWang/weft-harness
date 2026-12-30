import type { ModelAdapter, ModelRequest, ModelResponse, ToolCall } from "../core/types.js";

export const DEMO_VERIFIER = `import fs from "node:fs";
const expected = "Hello Harness";
const actual = fs.existsSync("solution.txt") ? fs.readFileSync("solution.txt", "utf8").trim() : "";
if (actual !== expected) {
  console.error(\`验收失败：solution.txt 应为 \${expected}，实际为 \${JSON.stringify(actual)}\`);
  process.exit(1);
}
console.log("独立验收通过：solution.txt 内容正确");
`;

export class MockModelAdapter implements ModelAdapter {
  readonly name = "mock-scripted-loop";

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const assistantCount = request.messages.filter((m) => m.role === "assistant").length;
    let content: string | null = null;
    let toolCalls: ToolCall[] = [];

    let callSeq = 0;
    const makeCall = (name: string, args: unknown): ToolCall => ({
      id: `mock_call_${assistantCount}_${callSeq++}`,
      name,
      argumentsText: JSON.stringify(args),
    });

    if (assistantCount === 0) {
      toolCalls = [makeCall("update_plan", {
        items: [
          { id: "1", title: "创建 solution.txt", status: "in_progress" },
          { id: "2", title: "通过独立 verify 验收", status: "pending" },
        ],
      })];
    } else if (assistantCount === 1) {
      toolCalls = [makeCall("write_file", { path: "solution.txt", content: "Hello" })];
    } else if (assistantCount === 2) {
      toolCalls = [makeCall("verify", {})];
    } else if (assistantCount === 3) {
      toolCalls = [
        makeCall("write_file", { path: "solution.txt", content: "Hello Harness" }),
        makeCall("update_plan", {
          items: [
            { id: "1", title: "创建 solution.txt", status: "done" },
            { id: "2", title: "通过独立 verify 验收", status: "in_progress" },
          ],
        }),
      ];
    } else if (assistantCount === 4) {
      toolCalls = [
        makeCall("verify", {}),
        makeCall("update_plan", {
          items: [
            { id: "1", title: "创建 solution.txt", status: "done" },
            { id: "2", title: "通过独立 verify 验收", status: "done" },
          ],
        }),
      ];
    } else {
      content = "已完成：solution.txt 内容为 Hello Harness，独立 verify 已通过。模拟模型前四步用于演示失败与纠正，并非真实推理。";
    }

    return {
      content,
      toolCalls,
      rawMessage: {
        role: "assistant",
        content,
        ...(toolCalls.length
          ? {
              tool_calls: toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.argumentsText },
              })),
            }
          : {}),
      },
    };
  }
}
