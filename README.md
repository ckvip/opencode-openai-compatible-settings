# OpenAI Compatible（OpenCode 插件 · 多服务 + 轮询）

在 OpenCode Desktop 的 **Settings → Extensions → Plugins** 里管理任意数量的 OpenAI 兼容服务：每个服务填写 Base URL 和 API Key，自动识别 `/models` 中的可用模型，测试对话连通性，并把启用的服务同时写入全局 `opencode.json` 的 `providers.<id>`。

开启**轮询**后，插件在本机回环地址启动一个轻量网关（默认 `http://127.0.0.1:17870/v1`，端口被占用时自动顺延），并把它写入为一个轮询池提供商（默认 `providers.compat-pool`）。发往轮询池的每个请求会按顺序轮流分发给提供该模型的已启用服务；遇到网络错误、超时、`429` 或 `5xx` 时自动切换到下一个候选服务，流式（SSE）响应边收边转发。

## 功能

- **多服务管理**：添加 / 编辑 / 启用 / 停用 / 删除多个 OpenAI 兼容服务，各自保存 Base URL、API Key、模型列表和默认测试模型；停用的服务会从 `opencode.json` 移除但保留模型信息，随时可重新启用。
- **识别模型**：调用 `GET {baseURL}/models`，解析 `{ data: [{ id, name }] }`、`{ models: [...] }` 或数组格式。
- **测试**：调用 `POST {baseURL}/chat/completions` 发送一次最小对话（`Reply with the single word: OK`），返回模型、回复、耗时和 token 数。
- **保存服务**：把 `providers.<id>` 写入全局配置（`package: "@opencode/ai/providers/openai-compatible"`、`settings.baseURL`、`settings.apiKey`、`models`），写前保留 `opencode.json.bak-openai-compatible` 备份；内容未变化时不改写配置文件。
- **轮询池**：可开关、可设置监听端口和池提供商 ID；池提供商包含所有已启用服务模型的并集。面板实时显示网关运行状态、每个服务已转发次数和最近一次错误。
- **自动迁移**：旧版单服务 `settings.json` 会自动迁移为多服务的第一个服务；没有 `settings.json` 但 `opencode.json` 已有兼容提供商时也会自动导入。
- 状态保存在 `<XDG_DATA_HOME|~/.local/share>/opencode/openai-compatible/settings.json`，权限 0600。
- 同时注册工具命名空间 `openai-compatible`（`discover` / `test` / `save` / `toggle` / `remove` / `polling` / `state`），可在会话里直接调用。

## 安装

从 npm 安装：

```powershell
opencode plugin add opencode-openai-compatible-settings
```

或在全局 `opencode.json` 的 `plugins` 中加入：

```json
{
  "package": "./openai-compatible",
  "options": {
    "timeoutMs": 15000
  }
}
```

`options` 可选：

| 选项 | 默认 | 说明 |
|---|---|---|
| `timeoutMs` | `15000` | 识别模型 / 测试对话的网络超时（毫秒） |
| `configPath` | 全局 `opencode.json` | 覆盖要写入的配置文件路径 |

重启 OpenCode Desktop 后，Desktop 会按 GUI 插件文件哈希请求确认启用（capabilities: `server-rpc`）。启用后在 **Settings → Plugins → OpenAI 兼容服务（多服务 + 轮询）** 中操作。

## 轮询规则

- 只把请求分发给**已启用**且模型列表包含该请求 `model` 的服务；没有任何服务提供该模型时直接返回 `404`（不会乱发给别的服务）。
- 每个模型维护独立的轮询游标：第 1 次请求给 A，第 2 次给 B，第 3 次回到 A。
- 上游不可达、超时（180 秒连接/响应头超时）或返回 `408 / 425 / 429 / 500 / 502 / 503 / 504 / 522 / 524` 且还有下一个候选时，自动换下一个服务重试；`400 / 401 / 403 / 404 / 422` 等确定性错误直接回传给 OpenCode。
- 网关只监听 `127.0.0.1`，忽略 OpenCode 发来的占位 Key，按目标服务的 `apiKey` 重新设置 `Authorization: Bearer ...`；不修改请求体。
- 网关每次从 `settings.json` 读取服务列表和开关，所以配置更新立即生效，无需重启网关。
- 如果端口已被另一个 OpenCode 进程启动的同名网关占用且健康检查通过，会复用该网关并在状态中标注。

## 目录结构

```text
openai-compatible/
├── package.json          # exports: ".", "./rpc", "./gui-experimental"
├── src/
│   ├── index.ts          # server 端：RPC 处理器、启动同步、工具命名空间
│   ├── rpc.ts            # RPC 方法 schema：getState/discover/test/saveService/removeService/setEnabled/setPolling
│   ├── store.ts          # settings.json v2 数据结构、v1 迁移、模型并集
│   ├── sync.ts           # opencode.json providers 对账（服务 + 轮询池）
│   ├── gateway.ts        # 本地轮询网关（node:http 反向代理，SSE 透传 + 故障切换）
│   └── core.ts           # 地址归一化、/models 解析、chat 测试、JSONC 配置读写
├── gui/
│   ├── plugin.toml       # GUI 插件清单
│   └── init.js           # Settings 面板：轮询开关/端口、服务列表、编辑表单、状态
└── node_modules/jsonc-parser  # 内置依赖，保留 opencode.json 的注释与格式
```

## Base URL 归一化

- `192.168.1.2:1234` → `http://192.168.1.2:1234/v1`
- 末尾的 `/chat/completions`、`/models` 会被去掉
- 只接受 `http://` 或 `https://`

## 保存后的生效方式

保存会修改 `opencode.json`，正在运行的 OpenCode 需要重启 Desktop，或执行 `opencode reload` 后加载新的 `providers.<id>`。轮询网关本身随插件 `setup()` 启动/停止，配置变化立即生效。
