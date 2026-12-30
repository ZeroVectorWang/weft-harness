import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { isReadOnlyCommand, resolveInsideWorkspace } from "../core/policy.js";
import { isPlanStatus } from "../core/state.js";
import type { HarnessConfig, ToolResult, ToolSchema } from "../core/types.js";

export const toolSchemas: ToolSchema[] = [
  {
    type: "function",
    function: {
      name: "update_plan",
      description: "创建或更新外部任务计划。计划只是状态记录，不会自动执行步骤。",
      parameters: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                status: { type: "string", enum: ["pending", "in_progress", "done"] },
              },
              required: ["id", "title", "status"],
            },
          },
        },
        required: ["items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "读取工作区内文本文件的一部分，避免一次塞入超大内容。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "number", description: "起始字符位置，默认 0" },
          limit: { type: "number", description: "最多读取字符数，默认 12000" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "原子写入工作区内文件。会记录为环境变更，使旧的验证失效。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description: "精确替换唯一匹配的文本。零次或多次匹配都拒绝执行，避免盲改。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["path", "oldText", "newText"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "在工作区执行命令。未命中自动允许规则时需要用户审批。命令执行视为潜在环境变更。",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verify",
      description: "运行由 Harness 固定配置的独立验收命令，模型不能临时修改验收标准。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
];

interface CommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

function decodeOutput(buf: Buffer): string {
  if (!buf.length) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

function runShell(rawCommand: string, cwd: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    const command = process.platform === "win32" ? `chcp 65001>nul & ${rawCommand}` : rawCommand;
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const currentOut = () => decodeOutput(Buffer.concat(stdoutChunks));
    const currentErr = () => decodeOutput(Buffer.concat(stderrChunks));

    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (child.pid) {
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        } else {
          child.kill("SIGKILL");
        }
      }
      finish({ ok: false, exitCode: -1, stdout: currentOut(), stderr: `${currentErr()}\n命令超时已被终止` });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      outBytes += chunk.length;
      while (outBytes > 200_000 && stdoutChunks.length > 1) outBytes -= stdoutChunks.shift()!.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      errBytes += chunk.length;
      while (errBytes > 200_000 && stderrChunks.length > 1) errBytes -= stderrChunks.shift()!.length;
    });
    child.on("error", (error) => {
      finish({ ok: false, exitCode: -1, stdout: currentOut(), stderr: error.message });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, exitCode: code ?? -1, stdout: currentOut(), stderr: currentErr() });
    });
  });
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.harness-tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, content, "utf8");
  await rename(temp, file);
}

export class ToolRegistry {
  constructor(
    private workspace: string,
    private config: HarnessConfig,
  ) {}

  schemas(): ToolSchema[] {
    const osHint = process.platform === "win32" ? "Windows cmd.exe（用 dir/type，不要用 ls -la）" : process.platform;
    return toolSchemas.map((s) =>
      s.function.name === "run_command"
        ? { ...s, function: { ...s.function, description: `在 ${osHint} 中执行 Shell 命令。优先用 read_file 等文件工具减少命令审批。命中白名单的命令直接执行，其他命令需用户审批。` } }
        : s,
    );
  }

  async execute(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      switch (name) {
        case "update_plan": {
          if (!Array.isArray(args.items)) return { ok: false, output: null, error: "items 必须是数组" };
          const items = args.items.map((raw, index) => {
            const item = raw as Record<string, unknown>;
            if (!item.id || !item.title || !isPlanStatus(item.status)) {
              throw new Error(`第 ${index + 1} 个计划项字段不合法`);
            }
            return { id: String(item.id), title: String(item.title), status: item.status };
          });
          return { ok: true, output: { items }, mutated: false };
        }

        case "read_file": {
          const file = resolveInsideWorkspace(this.workspace, String(args.path ?? ""));
          const content = await readFile(file, "utf8");
          const offset = Math.max(0, Number(args.offset ?? 0));
          const limit = Math.min(30_000, Math.max(1, Number(args.limit ?? 12_000)));
          return {
            ok: true,
            output: {
              path: String(args.path),
              totalChars: content.length,
              offset,
              content: content.slice(offset, offset + limit),
              truncated: offset + limit < content.length,
            },
            mutated: false,
          };
        }

        case "write_file": {
          const file = resolveInsideWorkspace(this.workspace, String(args.path ?? ""));
          const content = String(args.content ?? "");
          await atomicWrite(file, content);
          return {
            ok: true,
            output: { path: String(args.path), bytes: Buffer.byteLength(content), written: true },
            mutated: true,
          };
        }

        case "apply_patch": {
          const file = resolveInsideWorkspace(this.workspace, String(args.path ?? ""));
          const oldText = String(args.oldText ?? "");
          const newText = String(args.newText ?? "");
          if (!oldText) return { ok: false, output: null, error: "oldText 不能为空" };
          const original = await readFile(file, "utf8");
          const first = original.indexOf(oldText);
          const last = original.lastIndexOf(oldText);
          if (first < 0 || first !== last) {
            return { ok: false, output: null, error: `旧文本匹配次数为 ${first < 0 ? 0 : "多次"}，要求恰好 1 次，未修改文件` };
          }
          const updated = original.slice(0, first) + newText + original.slice(first + oldText.length);
          await atomicWrite(file, updated);
          return {
            ok: true,
            output: { path: String(args.path), replacements: 1 },
            mutated: true,
          };
        }

        case "run_command": {
          const commandText = String(args.command);
          const result = await runShell(commandText, this.workspace, this.config.commandTimeoutMs);
          const mutated = !isReadOnlyCommand(commandText);
          return {
            ok: result.ok,
            output: { command: commandText, ...result, mutated },
            mutated,
          };
        }

        case "verify": {
          const result = await runShell(this.config.verificationCommand, this.workspace, this.config.commandTimeoutMs);
          return {
            ok: result.ok,
            output: { command: this.config.verificationCommand, ...result, mutated: false },
            mutated: false,
          };
        }

        default:
          return { ok: false, output: null, error: `未知工具：${name}` };
      }
    } catch (error) {
      return { ok: false, output: null, error: (error as Error).message, mutated: false };
    }
  }
}
