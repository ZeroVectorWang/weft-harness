import path from "node:path";
import type { HarnessConfig, PolicyDecision } from "./types.js";

export const DEFAULT_SAFE_PREFIXES = [
  "dir", "ls", "pwd", "cd", "type", "cat", "echo", "findstr", "where", "tree", "ver",
  "git status", "git diff", "git log", "git branch", "git show",
  "node verify.js", "node --version", "npm --version", "npm test", "npm run",
];

// 只读命令：不会修改工作区文件，命中时不会令既有 verify 验证失效
const READ_ONLY_HEADS = new Set([
  "dir", "ls", "pwd", "cd", "type", "cat", "echo", "findstr", "where", "tree", "ver", "chcp",
  "more", "sort", "head", "tail", "wc", "which", "whoami", "hostname",
]);

// 破坏性命令：即使配置了宽泛前缀也不自动放行，但仍可人工审批
const DESTRUCTIVE_HEADS = new Set([
  "rm", "del", "erase", "rmdir", "rd", "format", "diskpart", "shutdown", "mkfs",
  "reg", "regedit", "taskkill", "icacls", "takeown", "attrib", "move", "ren", "rename",
  "copy", "xcopy", "robocopy", "mklink", "fsutil", "bcdedit", "schtasks", "wmic",
]);

const READ_ONLY_GIT_SUB = new Set(["status", "diff", "log", "branch", "show"]);

export function resolveInsideWorkspace(workspace: string, requestedPath: string): string {
  if (typeof requestedPath !== "string" || requestedPath.trim() === "") {
    throw new Error("path 必须是非空字符串");
  }
  const root = path.resolve(workspace);
  const resolved = path.resolve(root, requestedPath);
  const relative = path.relative(root, resolved);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
    return resolved;
  }
  throw new Error(`禁止访问工作区之外的路径：${requestedPath}`);
}

/** 按 && || ; | & 拆分复合命令（忽略引号内分隔符与 2>&1），返回 trim 后的非空子命令段 */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (ch === "&" && current.trimEnd().endsWith("2>")) {
        current += ch;
        continue;
      }
      if (current.trim()) segments.push(current.trim());
      current = "";
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function stripQuotes(token: string): string {
  return token.replace(/^["']+|["']+$/g, "");
}

function headOf(segment: string): string {
  const first = stripQuotes(segment.trim().split(/\s+/)[0] ?? "").toLowerCase();
  return path.basename(first).replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

function hasFileRedirection(segment: string): boolean {
  const cleaned = segment.replace(/2>&1/g, "");
  return cleaned.includes(">") || cleaned.includes("<");
}

function matchesPrefix(segment: string, prefix: string): boolean {
  const p = prefix.trim();
  if (!p) return false;
  if (segment === p) return true;
  return segment.startsWith(p.endsWith(" ") ? p : `${p} `);
}

function segmentAllowed(segment: string, prefixes: readonly string[]): boolean {
  const head = headOf(segment);
  if (DESTRUCTIVE_HEADS.has(head)) return false;
  if (hasFileRedirection(segment)) return false;
  return prefixes.some((p) => matchesPrefix(segment, p));
}

export function isReadOnlyCommand(command: string): boolean {
  const segments = splitCommandSegments(command);
  if (!segments.length) return false;
  return segments.every((seg) => {
    if (hasFileRedirection(seg)) return false;
    const head = headOf(seg);
    if (READ_ONLY_HEADS.has(head)) return true;
    if (head === "git") {
      const sub = seg.trim().split(/\s+/)[1]?.toLowerCase();
      return Boolean(sub && READ_ONLY_GIT_SUB.has(sub)) && !seg.includes("--output");
    }
    return false;
  });
}

/** 为审批弹窗生成“记住”建议前缀：安全只读类记命令前缀，其他记完整子命令 */
export function suggestRememberPrefixes(command: string): string[] {
  const segments = splitCommandSegments(command);
  const out = new Set<string>();
  for (const seg of segments) {
    if (hasFileRedirection(seg) || DESTRUCTIVE_HEADS.has(headOf(seg))) continue;
    const head = headOf(seg);
    const tokens = seg.split(/\s+/);
    if (head === "git" && tokens[1]) {
      out.add(`git ${tokens[1].replace(/["']/g, "")}`);
    } else if (head === "npm" && tokens[1]?.toLowerCase() === "run" && tokens[2]) {
      out.add(`npm run ${tokens[2].replace(/["']/g, "")}`);
    } else if (READ_ONLY_HEADS.has(head)) {
      out.add(head);
    } else {
      out.add(seg);
    }
  }
  return [...out];
}

export function evaluateToolPolicy(
  toolName: string,
  args: Record<string, unknown>,
  config: HarnessConfig,
  workspace: string,
  runtimeAllowedPrefixes: readonly string[] = [],
): PolicyDecision {
  if (toolName === "read_file" || toolName === "write_file" || toolName === "apply_patch") {
    try {
      const resolved = resolveInsideWorkspace(workspace, String(args.path ?? ""));
      const relative = path.relative(path.resolve(workspace), resolved);
      const firstPart = relative.split(path.sep)[0];
      if (config.protectedNames.some((name) => firstPart === name || firstPart === `${name}.`)) {
        return { action: "deny", reason: `受保护路径不可通过文件工具修改：${firstPart}` };
      }
      if (firstPart.toLowerCase() === ".env" || firstPart.toLowerCase().endsWith(".env")) {
        return { action: "deny", reason: "禁止通过文件工具直接读取或覆盖 .env 类敏感文件" };
      }
    } catch (error) {
      return { action: "deny", reason: (error as Error).message };
    }
  }

  if (toolName === "run_command") {
    const command = String(args.command ?? "").trim();
    if (!command) return { action: "deny", reason: "空命令不允许执行" };
    const lowered = command.toLowerCase();
    const alwaysDeny = ["rm -rf /", "del /s /q c:\\", "format c:", "shutdown /s", "mkfs"];
    if (alwaysDeny.some((part) => lowered.includes(part))) {
      return { action: "deny", reason: "命中硬性危险命令黑名单，即使批准也不执行" };
    }

    const configPrefixes = (Array.isArray(config.autoAllowCommandPrefixes) ? config.autoAllowCommandPrefixes : [])
      .filter((p) => typeof p === "string" && p.trim());
    const runtimePrefixes = runtimeAllowedPrefixes.filter((p) => typeof p === "string" && p.trim());
    const allPrefixes = [...configPrefixes, ...runtimePrefixes];

    const segments = splitCommandSegments(command);
    const blockedSegments = segments.filter((seg) => !segmentAllowed(seg, allPrefixes));
    if (segments.length > 0 && blockedSegments.length === 0) {
      const onlyRuntime = !segments.every((seg) => segmentAllowed(seg, configPrefixes));
      return {
        action: "allow",
        reason: onlyRuntime
          ? "命中本会话已记住的免审批命令（复合命令每一段均已通过检查）"
          : "命中自动允许命令白名单（复合命令每一段均已通过检查）",
      };
    }
    const blockedHint = blockedSegments.map((s) => s.slice(0, 40)).join(" | ");
    return { action: "ask", reason: `未命中自动放行白名单的子命令：${blockedHint}` };
  }

  return { action: "allow", reason: "属于低风险默认工具或受工作区边界约束的工具" };
}
