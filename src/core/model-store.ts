import { readFile, writeFile, chmod } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { HarnessConfig, ModelProfile } from "./types.js";
import { saveConfig, syncMirrorFromActive } from "./config.js";

export interface SecretCodec {
  isAvailable: () => boolean;
  encrypt: (plain: string) => string;
  decrypt: (encoded: string) => string;
}

export interface PublicModelProfile extends ModelProfile {
  hasKey: boolean;
  keySource: "saved" | "env" | "none";
}

export interface ModelInput {
  label?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  apiKeyEnv?: unknown;
  clearKey?: unknown;
  setActive?: unknown;
}

interface SecretFile {
  keys: Record<string, string>;
}

export class ModelStore {
  private secretsFile: string;
  private secretCache: SecretFile | null = null;

  constructor(
    private configFile: string,
    private getConfig: () => HarnessConfig,
    private setConfig: (next: HarnessConfig) => void,
    private codec?: SecretCodec,
  ) {
    this.secretsFile = path.join(path.dirname(configFile), "model-secrets.json");
  }

  private async readSecrets(): Promise<SecretFile> {
    if (this.secretCache) return this.secretCache;
    try {
      const parsed = JSON.parse(await readFile(this.secretsFile, "utf8")) as SecretFile;
      this.secretCache = { keys: parsed?.keys && typeof parsed.keys === "object" ? parsed.keys : {} };
    } catch {
      this.secretCache = { keys: {} };
    }
    return this.secretCache;
  }

  private async writeSecrets(next: SecretFile): Promise<void> {
    this.secretCache = next;
    await writeFile(this.secretsFile, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(this.secretsFile, 0o600).catch(() => {});
  }

  private encodeKey(key: string): string {
    if (this.codec && this.codec.isAvailable()) {
      return `enc:${this.codec.encrypt(key)}`;
    }
    return `plain:${Buffer.from(key, "utf8").toString("base64")}`;
  }

  private decodeKey(stored: string | undefined): string | undefined {
    if (!stored) return undefined;
    try {
      if (stored.startsWith("enc:") && this.codec && this.codec.isAvailable()) {
        return this.codec.decrypt(stored.slice(4));
      }
      if (stored.startsWith("plain:")) {
        return Buffer.from(stored.slice(6), "base64").toString("utf8");
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async init(): Promise<void> {
    await this.readSecrets();
  }

  private async persist(next: HarnessConfig): Promise<void> {
    syncMirrorFromActive(next);
    await saveConfig(this.configFile, next);
    this.setConfig(next);
  }

  async list(): Promise<{ activeModelId: string; models: PublicModelProfile[] }> {
    await this.readSecrets();
    const cfg = this.getConfig();
    return {
      activeModelId: cfg.activeModelId,
      models: cfg.models.map((m) => {
        const saved = this.decodeKey(this.secretCache!.keys[m.id]);
        const envVal = process.env[m.apiKeyEnv] || process.env.MODEL_API_KEY;
        return {
          ...m,
          hasKey: Boolean(saved || envVal),
          keySource: saved ? "saved" : envVal ? "env" : "none",
        };
      }),
    };
  }

  private cleanInput(input: ModelInput) {
    const label = String(input.label ?? "").trim();
    const model = String(input.model ?? "").trim();
    const baseUrl = String(input.baseUrl ?? "").trim().replace(/\/+$/, "");
    const apiKeyEnv = String(input.apiKeyEnv ?? "MODEL_API_KEY").trim() || "MODEL_API_KEY";
    if (!model) throw new Error("模型名称（model）不能为空");
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) throw new Error("Base URL 必须以 http:// 或 https:// 开头");
    return { label: label || model, model, baseUrl, apiKeyEnv };
  }

  async add(input: ModelInput): Promise<PublicModelProfile> {
    await this.readSecrets();
    const clean = this.cleanInput(input);
    const id = `m_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const profile: ModelProfile = { id, ...clean };
    const next = structuredClone(this.getConfig());
    next.models.push(profile);
    if (input.setActive !== false || next.models.length === 1) next.activeModelId = id;
    await this.persist(next);

    const key = String(input.apiKey ?? "").trim();
    if (key) await this.saveKey(id, key);
    return (await this.list()).models.find((m) => m.id === id)!;
  }

  async update(id: string, input: ModelInput): Promise<PublicModelProfile> {
    await this.readSecrets();
    const next = structuredClone(this.getConfig());
    const idx = next.models.findIndex((m) => m.id === id);
    if (idx < 0) throw new Error("模型不存在或已被删除");
    next.models[idx] = { id, ...this.cleanInput(input) };
    if (input.setActive === true) next.activeModelId = id;
    await this.persist(next);

    if (input.clearKey === true) {
      delete this.secretCache!.keys[id];
      await this.writeSecrets(this.secretCache!);
    } else {
      const key = String(input.apiKey ?? "").trim();
      if (key) await this.saveKey(id, key);
    }
    return (await this.list()).models.find((m) => m.id === id)!;
  }

  async remove(id: string): Promise<void> {
    await this.readSecrets();
    const next = structuredClone(this.getConfig());
    const filtered = next.models.filter((m) => m.id !== id);
    if (filtered.length === next.models.length) throw new Error("模型不存在");
    next.models = filtered;
    if (next.activeModelId === id) next.activeModelId = filtered[0]?.id ?? "";
    await this.persist(next);
    delete this.secretCache!.keys[id];
    await this.writeSecrets(this.secretCache!);
  }

  async setActive(id: string): Promise<void> {
    const next = structuredClone(this.getConfig());
    if (!next.models.some((m) => m.id === id)) throw new Error("模型不存在");
    next.activeModelId = id;
    await this.persist(next);
  }

  private async saveKey(id: string, key: string): Promise<void> {
    await this.readSecrets();
    this.secretCache!.keys[id] = this.encodeKey(key);
    await this.writeSecrets(this.secretCache!);
  }

  async resolveProfile(id?: string): Promise<ModelProfile> {
    const cfg = this.getConfig();
    const profile = (id ? cfg.models.find((m) => m.id === id) : undefined)
      ?? cfg.models.find((m) => m.id === cfg.activeModelId)
      ?? cfg.models[0];
    if (!profile) throw new Error("尚未配置任何模型：请点击左下角「设置 → 模型」添加模型后再运行真实模型任务。");
    return profile;
  }

  async resolveKey(profile: ModelProfile, explicitKey?: string): Promise<string | undefined> {
    await this.readSecrets();
    const direct = explicitKey?.trim();
    if (direct) return direct;
    return this.decodeKey(this.secretCache!.keys[profile.id])
      || process.env[profile.apiKeyEnv]
      || process.env.MODEL_API_KEY
      || undefined;
  }

  async testConnection(input: { id?: string; baseUrl?: unknown; model?: unknown; apiKey?: unknown }): Promise<{ ok: boolean; latencyMs: number; reply: string; model: string }> {
    const baseUrl = String(input.baseUrl ?? "").trim().replace(/\/+$/, "");
    const model = String(input.model ?? "").trim();
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error("Base URL 无效");
    if (!model) throw new Error("请先填写模型名称");
    const profile = input.id ? this.getConfig().models.find((m) => m.id === input.id) : undefined;
    const key = await this.resolveKey(profile ?? { id: "", label: "", model, baseUrl, apiKeyEnv: "MODEL_API_KEY" }, String(input.apiKey ?? "").trim() || undefined);
    if (!key) throw new Error("缺少 API Key：请在表单中填入 Key，或先保存该模型的 Key");

    const startedAt = Date.now();
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "请只回复两个字：正常" }],
        max_tokens: 16,
        stream: false,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      throw new Error(`接口返回 HTTP ${res.status}：${text.slice(0, 500)}`);
    }
    let reply = "";
    try {
      const data = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
      reply = data.choices?.[0]?.message?.content ?? "";
    } catch {
      throw new Error("响应不是合法的 OpenAI 兼容 JSON，请检查 Base URL 是否包含 /v1 路径");
    }
    return { ok: true, latencyMs, reply: reply.slice(0, 120), model };
  }

  async fetchRemoteModels(input: { id?: string; baseUrl?: unknown; apiKey?: unknown }): Promise<string[]> {
    const baseUrl = String(input.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error("Base URL 无效");
    const profile = input.id ? this.getConfig().models.find((m) => m.id === input.id) : undefined;
    const key = await this.resolveKey(profile ?? { id: "", label: "", model: "", baseUrl, apiKeyEnv: "MODEL_API_KEY" }, String(input.apiKey ?? "").trim() || undefined);
    const res = await fetch(`${baseUrl}/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`获取模型列表失败 HTTP ${res.status}：${text.slice(0, 300)}`);
    const data = JSON.parse(text) as { data?: Array<{ id?: string }> };
    const ids = (data.data ?? []).map((m) => String(m.id ?? "").trim()).filter(Boolean).sort();
    if (!ids.length) throw new Error("接口返回的模型列表为空，请手动填写模型 ID");
    return ids;
  }
}
