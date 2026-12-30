import type { HarnessConfig, ModelAdapter, ModelRequest, ModelResponse } from "../core/types.js";

export class OpenAICompatibleModelAdapter implements ModelAdapter {
  readonly name: string;

  constructor(private config: HarnessConfig, private explicitApiKey?: string) {
    this.name = `openai-compatible:${config.model.model}`;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const apiKey = this.explicitApiKey || process.env[this.config.model.apiKeyEnv] || process.env.MODEL_API_KEY;
    if (!apiKey) {
      throw new Error(`未找到 API Key：请在「设置 → 模型」中为 ${this.config.model.model} 填写并保存 Key，或设置环境变量 ${this.config.model.apiKeyEnv}`);
    }
    const baseUrl = this.config.model.baseUrl.replace(/\/$/, "");
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model.model,
        messages: request.messages,
        tools: request.tools,
        tool_choice: "auto",
        stream: false,
      }),
      signal: request.signal,
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`模型 API 返回 ${response.status}: ${text.slice(0, 1500)}`);
    }
    const data = JSON.parse(text) as {
      choices?: Array<{ message?: Record<string, unknown> & { content?: string | null; tool_calls?: unknown[] } }>;
    };
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error("模型 API 返回中缺少 choices[0].message");

    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCalls = rawToolCalls.map((raw) => {
      const item = raw as { id?: string; function?: { name?: string; arguments?: string } };
      return {
        id: String(item.id ?? ""),
        name: String(item.function?.name ?? ""),
        argumentsText: String(item.function?.arguments ?? "{}"),
      };
    });

    return {
      content: message.content ?? null,
      toolCalls,
      rawMessage: message as ModelResponse["rawMessage"],
    };
  }
}
