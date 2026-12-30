import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { HarnessConfig, ModelProfile } from "./types.js";

export function normalizeConfig(raw: Partial<HarnessConfig>): HarnessConfig {
  const legacy = raw.model && typeof raw.model === "object" ? raw.model : null;
  let models: ModelProfile[] = Array.isArray(raw.models)
    ? raw.models
        .filter((m) => m && typeof m.model === "string" && typeof m.baseUrl === "string")
        .map((m) => ({
          id: String(m.id || randomUUID().slice(0, 8)),
          label: String(m.label || m.model),
          model: String(m.model).trim(),
          baseUrl: String(m.baseUrl).trim().replace(/\/+$/, ""),
          apiKeyEnv: String(m.apiKeyEnv || "MODEL_API_KEY").trim(),
        }))
    : [];

  if (!models.length && legacy?.model && legacy.baseUrl) {
    models = [{
      id: "default-deepseek",
      label: legacy.model,
      model: legacy.model,
      baseUrl: legacy.baseUrl.replace(/\/+$/, ""),
      apiKeyEnv: legacy.apiKeyEnv || "MODEL_API_KEY",
    }];
  }

  const requestedActive = String(raw.activeModelId ?? "");
  const active = models.find((m) => m.id === requestedActive) ?? models[0] ?? null;
  const activeModelId = active?.id ?? "";

  const mirror = active
    ? { model: active.model, baseUrl: active.baseUrl, apiKeyEnv: active.apiKeyEnv }
    : legacy
      ? { model: legacy.model, baseUrl: legacy.baseUrl, apiKeyEnv: legacy.apiKeyEnv || "MODEL_API_KEY" }
      : { model: "deepseek-chat", baseUrl: "https://api.deepseek.com", apiKeyEnv: "MODEL_API_KEY" };

  return { ...(raw as HarnessConfig), model: mirror, models, activeModelId };
}

export async function loadConfig(file: string): Promise<HarnessConfig> {
  const raw = JSON.parse(await readFile(file, "utf8")) as Partial<HarnessConfig>;
  const config = normalizeConfig(raw);
  assertValidConfig(config);
  return config;
}

export async function saveConfig(file: string, config: HarnessConfig): Promise<void> {
  const normalized = normalizeConfig(config);
  assertValidConfig(normalized);
  await writeFile(file, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
}

export function assertValidConfig(config: HarnessConfig): void {
  if (!config || typeof config !== "object") throw new Error("配置必须是 JSON 对象");
  if (typeof config.systemPrompt !== "string" || !config.systemPrompt.trim()) throw new Error("systemPrompt 不能为空");
  for (const key of ["maxTurns", "maxToolCallsPerTurn", "maxContextChars", "commandTimeoutMs", "maxToolOutputChars"] as const) {
    if (!Number.isInteger(config[key]) || config[key] <= 0) throw new Error(`${key} 必须是正整数`);
  }
  if (config.maxTurns > 200) throw new Error("maxTurns 不能超过 200");
  if (config.maxContextChars < 4000) throw new Error("maxContextChars 不能小于 4000");
  if (typeof config.verificationCommand !== "string" || !config.verificationCommand.trim()) {
    throw new Error("verificationCommand 不能为空");
  }
  if (!Array.isArray(config.autoAllowCommandPrefixes) || !Array.isArray(config.protectedNames)) {
    throw new Error("autoAllowCommandPrefixes 和 protectedNames 必须是数组");
  }
  if (!Array.isArray(config.models)) throw new Error("models 必须是数组");
  const ids = new Set<string>();
  for (const m of config.models) {
    if (!m.model?.trim() || !m.baseUrl?.trim()) throw new Error("每个模型都必须填写模型名 model 和 baseUrl");
    if (!/^https?:\/\//i.test(m.baseUrl)) throw new Error(`模型 ${m.label || m.model} 的 baseUrl 必须以 http(s):// 开头`);
    if (ids.has(m.id)) throw new Error(`模型 ID 重复：${m.id}`);
    ids.add(m.id);
  }
}

export function syncMirrorFromActive(config: HarnessConfig): void {
  const active = config.models.find((m) => m.id === config.activeModelId) ?? config.models[0];
  if (!active) return;
  config.activeModelId = active.id;
  config.model = { model: active.model, baseUrl: active.baseUrl, apiKeyEnv: active.apiKeyEnv };
}
