export type PlanStatus = "pending" | "in_progress" | "done";

export interface PlanItem {
  id: string;
  title: string;
  status: PlanStatus;
}

export interface VerificationRecord {
  ok: boolean;
  command: string;
  exitCode: number;
  output: string;
  mutationVersion: number;
  at: string;
}

export interface HarnessState {
  turn: number;
  plan: PlanItem[];
  mutationVersion: number;
  verifiedMutationVersion: number;
  verification: VerificationRecord | null;
  filesTouched: string[];
  toolCalls: number;
}

export type ChatMessage = {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
  [key: string]: unknown;
};

export interface ToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ModelRequest {
  messages: ChatMessage[];
  tools: ToolSchema[];
  signal: AbortSignal;
}

export interface ModelResponse {
  content: string | null;
  toolCalls: ToolCall[];
  rawMessage: ChatMessage;
}

export interface ModelAdapter {
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
}

export interface ToolResult {
  ok: boolean;
  output: unknown;
  error?: string;
  mutated?: boolean;
}

export interface ModelProfile {
  id: string;
  label: string;
  model: string;
  baseUrl: string;
  apiKeyEnv: string;
}

export interface HarnessConfig {
  systemPrompt: string;
  requirePlan: boolean;
  requireVerification: boolean;
  maxTurns: number;
  maxToolCallsPerTurn: number;
  maxContextChars: number;
  commandTimeoutMs: number;
  maxToolOutputChars: number;
  verificationCommand: string;
  autoAllowCommandPrefixes: string[];
  protectedNames: string[];
  model: {
    model: string;
    baseUrl: string;
    apiKeyEnv: string;
  };
  models: ModelProfile[];
  activeModelId: string;
}

export interface PolicyDecision {
  action: "allow" | "ask" | "deny";
  reason: string;
}

export interface ApprovalInfo {
  approvalId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface HarnessOptions {
  id: string;
  task: string;
  mode: "mock" | "real";
  workspace: string;
  dataDir?: string;
  config: HarnessConfig;
  apiKey?: string;
  runtimeAllowedPrefixes?: string[];
  approve: (info: ApprovalInfo) => Promise<boolean>;
  signal?: AbortSignal;
}
