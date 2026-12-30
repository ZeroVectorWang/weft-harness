import { randomUUID } from "node:crypto";
import path from "node:path";
import type { StoredEvent } from "./core/event-store.js";
import { runHarness } from "./core/harness.js";
import type { ApprovalInfo, HarnessConfig, HarnessState, ModelProfile } from "./core/types.js";

export interface ManagedRun {
  id: string;
  task: string;
  mode: "mock" | "real";
  status: "running" | "waiting_approval" | "completed" | "failed" | "stopped";
  startedAt: string;
  modelId?: string;
  modelName?: string;
  events: StoredEvent[];
  pendingApproval: ApprovalInfo | null;
  state: HarnessState | null;
  summary: string;
  controller: AbortController;
  workspace: string;
  autoAllowPrefixes: string[];
}

export class RunManager {
  private runs = new Map<string, ManagedRun>();
  private approvalResolvers = new Map<string, (approved: boolean) => void>();

  constructor(
    private configProvider: () => HarnessConfig,
    private rootDir = process.cwd(),
    private resolveModel?: (modelId?: string) => Promise<{ profile: ModelProfile; apiKey?: string }>,
  ) {}

  list() {
    return [...this.runs.values()]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((run) => ({
        id: run.id,
        task: run.task,
        mode: run.mode,
        status: run.status,
        startedAt: run.startedAt,
        modelId: run.modelId,
        modelName: run.modelName,
        summary: run.summary,
        workspace: run.workspace,
      }));
  }

  get(id: string) {
    return this.runs.get(id) ?? null;
  }

  start(input: { task: string; mode: "mock" | "real"; workspace?: string; modelId?: string }): ManagedRun {
    if (!input.task?.trim()) throw new Error("任务不能为空");
    if (input.mode !== "mock" && input.mode !== "real") throw new Error("mode 必须是 mock 或 real");
    const id = randomUUID().replace(/-/g, "").slice(0, 12);
    const workspace = path.resolve(input.workspace?.trim() || path.join(this.rootDir, "workspaces", id));
    const record: ManagedRun = {
      id,
      task: input.task,
      mode: input.mode,
      status: "running",
      startedAt: new Date().toISOString(),
      events: [],
      pendingApproval: null,
      state: null,
      summary: "",
      controller: new AbortController(),
      workspace,
      autoAllowPrefixes: [],
    };
    this.runs.set(id, record);

    const runConfig = structuredClone(this.configProvider());
    const execute = async () => {
      let apiKey: string | undefined;
      if (input.mode === "real") {
        if (this.resolveModel) {
          const resolved = await this.resolveModel(input.modelId);
          runConfig.model = { model: resolved.profile.model, baseUrl: resolved.profile.baseUrl, apiKeyEnv: resolved.profile.apiKeyEnv };
          record.modelId = resolved.profile.id;
          record.modelName = resolved.profile.label;
          apiKey = resolved.apiKey;
        } else {
          record.modelName = runConfig.model.model;
        }
      } else {
        record.modelName = "mock-scripted-loop";
      }
      return runHarness(
      {
        id,
        task: input.task,
        mode: input.mode,
        workspace,
        dataDir: path.join(this.rootDir, "data", "runs"),
        config: runConfig,
        apiKey,
        runtimeAllowedPrefixes: record.autoAllowPrefixes,
        signal: record.controller.signal,
        approve: (info) => this.waitForApproval(record, info),
      },
      {
        onEvent: (event) => {
          record.events.push(event);
          const stateEvent = event.data.state as HarnessState | undefined;
          if (stateEvent) record.state = structuredClone(stateEvent);
        },
      },
      );
    };

    void execute().then((outcome) => {
      record.status = outcome.status;
      record.summary = outcome.summary;
      record.state = outcome.state;
      record.pendingApproval = null;
    }).catch((error) => {
      record.status = "failed";
      record.summary = (error as Error).message || "运行异常";
      record.pendingApproval = null;
      record.events.push({
        seq: record.events.length + 1,
        runId: record.id,
        type: "run.failed",
        at: new Date().toISOString(),
        data: { reason: record.summary },
      });
    });

    return record;
  }

  decideApproval(runId: string, approvalId: string, approved: boolean, rememberPrefixes: string[] = []): boolean {
    const run = this.runs.get(runId);
    if (!run || run.pendingApproval?.approvalId !== approvalId) return false;
    const resolve = this.approvalResolvers.get(approvalId);
    if (!resolve) return false;
    if (approved) {
      for (const p of rememberPrefixes) {
        if (p && !run.autoAllowPrefixes.includes(p)) run.autoAllowPrefixes.push(p);
      }
    }
    this.approvalResolvers.delete(approvalId);
    run.pendingApproval = null;
    run.status = "running";
    resolve(approved);
    return true;
  }

  stop(runId: string): boolean {
    const run = this.runs.get(runId);
    if (!run || (run.status !== "running" && run.status !== "waiting_approval")) return false;
    run.controller.abort();
    if (run.pendingApproval) {
      const resolve = this.approvalResolvers.get(run.pendingApproval.approvalId);
      this.approvalResolvers.delete(run.pendingApproval.approvalId);
      run.pendingApproval = null;
      resolve?.(false);
    }
    return true;
  }

  private waitForApproval(run: ManagedRun, info: ApprovalInfo): Promise<boolean> {
    run.pendingApproval = info;
    run.status = "waiting_approval";
    return new Promise<boolean>((resolve) => {
      this.approvalResolvers.set(info.approvalId, resolve);
    });
  }
}
