import type { HarnessState, PlanItem, PlanStatus, ToolResult } from "./types.js";

export function createInitialState(): HarnessState {
  return {
    turn: 0,
    plan: [],
    mutationVersion: 0,
    verifiedMutationVersion: -1,
    verification: null,
    filesTouched: [],
    toolCalls: 0,
  };
}

export function reduceToolResult(
  state: HarnessState,
  toolName: string,
  result: ToolResult,
): void {
  state.toolCalls += 1;
  if (!result.ok) return;

  if (toolName === "update_plan") {
    const output = result.output as { items?: PlanItem[] };
    if (Array.isArray(output.items)) state.plan = structuredClone(output.items);
  }

  if (result.mutated) {
    state.mutationVersion += 1;
    if (toolName === "verify") {
      state.verifiedMutationVersion = state.mutationVersion;
    }
  }

  if (toolName === "write_file" || toolName === "apply_patch") {
    const output = result.output as { path?: string };
    if (output.path && !state.filesTouched.includes(output.path)) {
      state.filesTouched.push(output.path);
    }
  }

  if (toolName === "verify") {
    const output = result.output as {
      ok: boolean;
      command: string;
      exitCode: number;
      stdout: string;
      stderr: string;
    };
    state.verification = {
      ok: output.ok,
      command: output.command,
      exitCode: output.exitCode,
      output: `${output.stdout}${output.stderr}`.trim(),
      mutationVersion: state.mutationVersion,
      at: new Date().toISOString(),
    };
    state.verifiedMutationVersion = output.ok ? state.mutationVersion : -1;
  }
}

export function completionProblems(state: HarnessState, requirePlan: boolean, requireVerification: boolean): string[] {
  const problems: string[] = [];
  if (requirePlan && state.plan.length === 0) {
    problems.push("尚未建立计划，请先调用 update_plan。");
  }
  if (requirePlan && state.plan.some((item) => item.status !== "done")) {
    problems.push("计划中仍有未标记为 done 的步骤，请核对实际状态后更新计划。");
  }
  if (requireVerification && !state.verification?.ok) {
    problems.push("尚未通过独立 verify，模型自述不能作为完成证据。");
  } else if (requireVerification && state.verifiedMutationVersion !== state.mutationVersion) {
    problems.push("验证后又发生了修改，旧验证已失效，必须重新调用 verify。");
  }
  return problems;
}

export function isPlanStatus(value: unknown): value is PlanStatus {
  return value === "pending" || value === "in_progress" || value === "done";
}
