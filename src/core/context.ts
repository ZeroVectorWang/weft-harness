import type { ChatMessage, HarnessConfig, HarnessState } from "./types.js";

export function estimateTokens(messages: ChatMessage[]): number {
  const chars = JSON.stringify(messages).length;
  return Math.ceil(chars / 3);
}

export function buildContext(
  systemPrompt: string,
  history: ChatMessage[],
  state: HarnessState,
  config: HarnessConfig,
): ChatMessage[] {
  const projected = structuredClone(history);
  const envNote = process.platform === "win32"
    ? "运行环境：Windows (cmd.exe)。列目录用 dir（不要用 ls -la），查看文件优先使用 read_file 工具（不要用 type/cat 长输出），切换目录用 cd /d，路径使用反斜杠 \\，不要使用 pwd/grep 等 Unix 专属命令（当前目录已在工具参数或提示中给出）。"
    : `运行环境：${process.platform} POSIX Shell。`;
  const system: ChatMessage = { role: "system", content: `${systemPrompt}\n\n${envNote}\n能减少审批打扰的做法：优先使用 read_file / apply_patch / write_file 专用文件工具；需要 Shell 时，把多个只读检查合并为一条白名单内的命令。` };
  const stateMessage: ChatMessage = {
    role: "system",
    content: `Harness 实时状态（这是程序维护的事实，不是你的猜测）：\n${JSON.stringify({
      plan: state.plan,
      filesTouched: state.filesTouched,
      verification: state.verification,
      verificationStillValid:
        state.verification?.ok === true &&
        state.verifiedMutationVersion === state.mutationVersion,
      budget: { currentTurn: state.turn, maxTurns: config.maxTurns },
    })}`,
  };

  let messages: ChatMessage[] = [system, ...projected, stateMessage];
  const contentLength = (list: ChatMessage[]) => JSON.stringify(list).length;

  while (contentLength(messages) > config.maxContextChars) {
    const candidates = messages.filter(
      (m, index) =>
        index > 1 &&
        index < messages.length - 6 &&
        m.role === "tool" &&
        typeof m.content === "string" &&
        m.content.length > 800,
    );
    const target = candidates[0];
    if (!target) break;
    target.content = `${String(target.content).slice(0, 700)}\n...[程序已压缩这条旧工具输出；完整记录仍在事件日志，必要时用工具重读]...`;
  }

  if (contentLength(messages) > config.maxContextChars) {
    const firstUserIndex = projected.findIndex((m) => m.role === "user");
    const recent = projected.slice(-12);
    const firstUser = firstUserIndex >= 0 ? projected[firstUserIndex] : history[0];
    messages = [
      system,
      ...(firstUser ? [firstUser] : []),
      {
        role: "system",
        content: "较早过程已因上下文预算省略；请以 Harness 实时状态、计划、文件现状和后续验证为准。",
      },
      ...recent,
      stateMessage,
    ];
  }

  return messages;
}
