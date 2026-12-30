import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { buildContext, estimateTokens } from "./context.js";
import { EventStore, type StoredEvent } from "./event-store.js";
import { evaluateToolPolicy } from "./policy.js";
import { completionProblems, createInitialState, reduceToolResult } from "./state.js";
import type {
  ApprovalInfo,
  ChatMessage,
  HarnessOptions,
  HarnessState,
  ModelAdapter,
  ToolCall,
} from "./types.js";
import { MockModelAdapter, DEMO_VERIFIER } from "../model/mock.js";
import { OpenAICompatibleModelAdapter } from "../model/openai-compatible.js";
import { ToolRegistry } from "../tools/registry.js";

export interface RunOutcome {
  status: "completed" | "failed" | "stopped";
  summary: string;
  state: HarnessState;
}

export interface HarnessHooks {
  onEvent?: (event: StoredEvent) => void;
  createModel?: (options: HarnessOptions) => ModelAdapter;
}

export async function runHarness(options: HarnessOptions, hooks: HarnessHooks = {}): Promise<RunOutcome> {
  const { config } = options;
  const workspace = path.resolve(options.workspace);
  const eventsDir = options.dataDir
    ? path.resolve(options.dataDir, options.id)
    : path.resolve("data", "runs", options.id);
  const store = new EventStore(options.id, eventsDir);
  await store.init();
  await mkdir(workspace, { recursive: true });

  const state = createInitialState();
  const history: ChatMessage[] = [];
  let registry: ToolRegistry;
  let lastSummary = "";

  const emit = async (type: string, data: Record<string, unknown> = {}) => {
    const event = await store.append(type, data);
    hooks.onEvent?.(event);
    return event;
  };

  try {
    if (options.mode === "mock") {
      await writeFile(path.join(workspace, "verify.js"), DEMO_VERIFIER, "utf8");
    }

    const model = hooks.createModel
      ? hooks.createModel(options)
      : options.mode === "mock"
        ? new MockModelAdapter()
        : new OpenAICompatibleModelAdapter(config, options.apiKey);
    registry = new ToolRegistry(workspace, config);
    const schemas = registry.schemas();

    history.push({ role: "user", content: options.task });
    await emit("run.started", {
      task: options.task,
      mode: options.mode,
      workspace,
      model: model.name,
      policy: {
        requirePlan: config.requirePlan,
        requireVerification: config.requireVerification,
        maxTurns: config.maxTurns,
        maxToolCallsPerTurn: config.maxToolCallsPerTurn,
        verificationCommand: config.verificationCommand,
        autoAllowCommandPrefixes: config.autoAllowCommandPrefixes,
      },
    });
    await emit("message.appended", { message: history[0] });

    for (let turn = 1; turn <= config.maxTurns; turn++) {
      if (options.signal?.aborted) throw new Error("用户停止任务");
      state.turn = turn;
      const context = buildContext(config.systemPrompt, history, state, config);
      await emit("context.built", {
        turn,
        messageCount: context.length,
        estimatedTokens: estimateTokens(context),
        characters: JSON.stringify(context).length,
        messages: context,
      });

      const response = await model.complete({ messages: context, tools: schemas, signal: options.signal ?? new AbortController().signal });
      history.push(response.rawMessage);
      await emit("model.responded", {
        turn,
        content: response.content,
        toolCalls: response.toolCalls,
        model: model.name,
      });
      await emit("message.appended", { message: response.rawMessage });

      if (response.toolCalls.length === 0) {
        lastSummary = response.content ?? "(模型返回了空内容)";
        const problems = completionProblems(
          state,
          config.requirePlan,
          config.requireVerification,
        );
        if (problems.length === 0) {
          await emit("run.completed", { summary: lastSummary, state });
          return { status: "completed", summary: lastSummary, state };
        }

        const feedback: ChatMessage = {
          role: "system",
          content: `[Harness 验收拒绝] 你现在不能结束任务。原因：\n${problems.map((p) => `- ${p}`).join("\n")}\n请继续调用工具处理，不要只重复说明。`,
        };
        history.push(feedback);
        await emit("verification.rejected", { problems, turn });
        await emit("message.appended", { message: feedback });
        continue;
      }

      for (let index = 0; index < response.toolCalls.length; index++) {
        const call = response.toolCalls[index];
        if (index >= config.maxToolCallsPerTurn) {
          await appendToolResult(call, {
            ok: false,
            output: null,
            error: `单轮工具调用超过上限 ${config.maxToolCallsPerTurn}，本次未执行`,
          });
          continue;
        }
        await executeOneCall(call);
      }
    }

    await emit("run.failed", { reason: `达到 maxTurns=${config.maxTurns} 后仍未通过完成门禁`, state });
    return { status: "failed", summary: "达到最大轮次仍未完成", state };
  } catch (error) {
    const message = (error as Error).message;
    const stopped = options.signal?.aborted;
    await emit(stopped ? "run.stopped" : "run.failed", { reason: message, state });
    return { status: stopped ? "stopped" : "failed", summary: message, state };
  }

  async function appendToolResult(call: ToolCall, result: Parameters<typeof reduceToolResult>[2]): Promise<void> {
    reduceToolResult(state, call.name, result);
    const outputText = JSON.stringify(result).slice(0, config.maxToolOutputChars);
    const message: ChatMessage = {
      role: "tool",
      tool_call_id: call.id,
      content: outputText,
    };
    history.push(message);
    await emit("message.appended", { message });
  }

  async function executeOneCall(call: ToolCall): Promise<void> {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(call.argumentsText || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("参数必须是 JSON 对象");
      args = parsed as Record<string, unknown>;
    } catch (error) {
      const result = { ok: false, output: null, error: `工具参数 JSON 解析失败：${(error as Error).message}` };
      await emit("policy.checked", { toolName: call.name, action: "deny", reason: result.error });
      await appendToolResult(call, result);
      return;
    }

    const decision = evaluateToolPolicy(call.name, args, config, workspace, options.runtimeAllowedPrefixes ?? []);
    await emit("policy.checked", {
      toolCallId: call.id,
      toolName: call.name,
      args,
      action: decision.action,
      reason: decision.reason,
    });

    if (decision.action === "deny") {
      await appendToolResult(call, { ok: false, output: null, error: `策略拒绝：${decision.reason}` });
      return;
    }

    if (decision.action === "ask") {
      const info: ApprovalInfo = {
        approvalId: randomUUID(),
        toolName: call.name,
        args,
        reason: decision.reason,
      };
      await emit("approval.requested", { ...info });
      const approved = await options.approve(info);
      await emit("approval.decided", { approvalId: info.approvalId, approved });
      if (!approved) {
        await appendToolResult(call, { ok: false, output: null, error: "用户拒绝了本次操作，未执行。请改用其他方法。" });
        return;
      }
    }

    await emit("tool.started", { toolCallId: call.id, toolName: call.name, args });
    const result = await registry.execute(call.name, args);
    await appendToolResult(call, result);
    await emit("tool.finished", { toolCallId: call.id, toolName: call.name, result, state });
  }
}
