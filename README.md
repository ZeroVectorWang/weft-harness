# Weft · 织纬

> 把孤立的推理，织成连续的交付。

Weft 是一个**透明、可检查、策略驱动的开源 Agent Harness（智能体执行框架）与桌面客户端**。

模型只负责判断下一步，Harness 负责上下文、工具、权限、验证、事件日志和恢复。Weft 的设计目标是让开发者能够**直接看到并修改智能体内部的运行逻辑**：每一轮模型看到了什么上下文、为什么调用某个工具、策略层放行还是拦截、什么证据才允许任务结束，全部摊开在你面前。

## 为什么叫 Weft

织布时，**经线（Warp）**是固定不动的骨架，对应程序持有的状态、事件日志、权限策略与验收门禁；**纬线（Weft）**是一次次来回穿梭的线，对应 `模型 → 工具 → 结果 → 模型` 的执行循环。模型每次被调用都是一次独立推理，是纬线一次次穿回去，才把孤立的推理织成连续的交付。

## 核心机制

- **上下文投影（Context Projection）**：程序保存完整状态，每轮按预算挑选、压缩后发给模型；右侧面板可直接查看任意一轮实际发给模型的完整 `messages`。
- **策略层不可绕过（Policy Gate）**：路径越界保护、受保护文件、Shell 命令逐段检查（`&&` / `||` / `;` / `|`）、写重定向拦截、白名单自动放行、审批支持「单次 / 本会话免批 / 永久免批」。
- **完成门禁（Completion Gate）**：模型口头说“做完了”不算完成；支持强制计划完成检查与独立 `verify` 验收命令。验证通过后若再次修改文件，旧验证自动失效。
- **证据与事件溯源（Event Log）**：全部模型输入/输出、工具调用、审批与策略决策追加写入 JSONL 事件日志，可随时回放。
- **模型统一管理**：设置中心集中添加/编辑/删除模型，内置 DeepSeek、OpenAI、Kimi、智谱 GLM、通义千问、OpenRouter、Ollama 模板；支持拉取模型列表、测试连接延迟、默认模型切换；API Key 在桌面端通过系统 DPAPI 加密存储，不写入主配置与日志。
- **桌面体验**：Codex / dsh 风格三栏工作台（会话与工作区分组、工具/Diff 卡片流、行内审批、环境/计划/上下文检查面板），支持安装版自动更新。

## 快速开始

### 下载桌面客户端（Windows）

前往 [Releases](https://github.com/ZeroVectorWang/weft-harness/releases/latest) 下载：

- `Weft-*-Setup-x64.exe`：安装版，支持自动检测并安装新版本。
- `Weft-*-Portable-x64.exe`：免安装便携版，双击即运行（便携版仅检测更新并引导下载新包）。

> 当前未配置商业代码签名证书，Windows SmartScreen 或第三方杀毒软件首次运行时可能提示未知发布者，选择允许即可。

### 从源码运行

需要 Node.js 22+（开发与测试环境为 Node 22）。

```bash
git clone https://github.com/ZeroVectorWang/weft-harness.git
cd weft-harness
npm install
npm run build

# 运行单元测试
npm test

# 命令行离线演示（模拟模型故意先写错、验收失败再修正）
npm run demo

# 启动浏览器实验台（默认 http://127.0.0.1:4310）
npm run start

# 开发模式启动 Electron 桌面客户端
npm run desktop
```

### 打包 Windows 安装包

```bash
npx electron-builder --win nsis portable --x64
```

产物位于 `release/` 目录，包含安装版、便携版以及供自动更新使用的 `latest.yml`。

## 使用真实模型

1. 打开客户端，左下角进入 **设置 → 模型服务**（或点底部输入框旁的小滑块图标）。
2. 点击 **+ 添加模型**，可选择服务商模板快速填充，或自定义 OpenAI 兼容的 `Base URL` 和模型 ID。
   - 注意：`Base URL` 填接口根地址（如 `https://api.deepseek.com` 或 `https://api.openai.com/v1`），不要带末尾的 `/chat/completions`。
3. 填入 API Key，可点击「拉取模型列表」「测试连接」验证连通性后保存。
4. 在底部输入框左侧的下拉框选择刚添加的模型，输入任务发送即可。

## 项目结构

```text
src/
  core/
    harness.ts      # Agent Loop 主循环、完成门禁、审批挂起与恢复
    context.ts      # 上下文投影、预算压缩、运行环境提示注入
    policy.ts       # 路径/命令策略评估、白名单匹配、只读判定
    state.ts        # 计划、验证状态与完成条件判定
    model-store.ts  # 模型配置与密钥隔离存储、连通性测试
    event-store.ts  # JSONL 追加事件存储
  model/            # 模拟模型适配器、OpenAI 兼容适配器
  tools/            # 内置工具注册与沙箱化执行（文件、补丁、Shell、计划、verify）
  web/public/       # 三栏工作台界面（原生 HTML/CSS/JS，无构建步骤）
  run-manager.ts    # 多会话运行管理、会话级免批白名单
  server.ts         # 本地 HTTP API 服务（供 CLI 与 Electron 内嵌）
electron/           # Electron 主进程、preload 桥接、自动更新管理
config/             # 默认策略配置
tests/              # 核心闭环、权限、模型存储单元测试
```

## 自定义 Harness 逻辑

大部分逻辑无需改代码即可在「设置」里调整：

- **运行策略**：是否强制计划、是否强制独立验收、最大轮次、系统提示词。
- **权限与限额**：Shell 自动放行前缀、受保护文件名、工具超时与输出截断长度。
- **高级 JSON**：直接编辑完整策略配置。

想改更深的机制时，关键入口都在 `src/core/` 下，模块职责单一，便于实验对照。

## 自动发布新版本（维护者）

仓库内置一键发布脚本 `scripts/publish-release.mjs`，通过 GitHub API 直接发布，不依赖 `git push`（适合 `github.com` 网页直连受限但 API 可达的网络环境）：

```bash
# 设置拥有 repo 权限的 Token（仅放环境变量，不要写进代码）
set GH_TOKEN=ghp_你的token

# 一条命令完成：升版本号 → 测试 → 打包 → 推 main → 建 Release 并上传安装包与 latest.yml
node scripts/publish-release.mjs 0.4.2 "本次更新说明"
```

发布后，老用户的安装版客户端会自动检测到新版本（更新源默认指向 `ZeroVectorWang/weft-harness`）。

> 关于更新源网络：`electron-updater` 默认从 `github.com` 下载 `latest.yml` 与安装包。如果你的网络直连 `github.com` 受限，可在客户端「设置 → 自动更新」中配置系统代理可达的更新源，或将 `latest.yml` 与 `Setup.exe` 放到自己的服务器/OSS 上并填写自定义更新源地址。

## License

MIT
