# OpenAI Compatible（OpenCode 插件）

在 OpenCode Desktop 的 **Settings → Extensions → Plugins** 里配置任意 OpenAI 兼容服务：填写 Base URL 和 API Key，自动识别 `/models` 中的可用模型，测试对话连通性，并把提供商写入全局 `opencode.json` 的 `providers.<id>`。

## 功能

- **识别模型**：调用 `GET {baseURL}/models`，解析 `{ data: [{ id, name }] }`、`{ models: [...] }` 或数组格式。
- **测试**：调用 `POST {baseURL}/chat/completions` 发送一次最小对话（`Reply with the single word: OK`），返回模型、回复、耗时和 token 数。
- **保存**：把 `providers.<id>` 写入全局配置（`package: "@opencode/ai/providers/openai-compatible"`、`settings.baseURL`、`settings.apiKey`、`models`），写前保留 `opencode.json.bak-openai-compatible` 备份。
- **移除**：从全局配置删除指定提供商。
- 表单内容（Base URL / API Key / 上次选择的模型）保存在 `<XDG_DATA_HOME|~/.local/share>/opencode/openai-compatible/settings.json`，权限 0600。
- 同时注册工具命名空间 `openai-compatible`（`discover` / `test` / `save`），可在会话里直接调用。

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
| `timeoutMs` | `15000` | 网络请求超时（毫秒） |
| `configPath` | 全局 `opencode.json` | 覆盖要写入的配置文件路径 |

重启 OpenCode Desktop 后，Desktop 会按 GUI 插件文件哈希请求确认启用（capabilities: `server-rpc`）。启用后在 **Settings → Plugins → OpenAI 兼容服务** 中操作。

## 目录结构

```text
openai-compatible/
├── package.json          # exports: ".", "./rpc", "./gui-experimental"
├── src/
│   ├── index.ts          # server 端：RPC 处理器 + 工具命名空间
│   ├── rpc.ts            # RPC 方法 schema：getState/discover/test/save/remove
│   └── core.ts           # 地址归一化、/models 解析、chat 测试、JSONC 配置读写
├── gui/
│   ├── plugin.toml       # GUI 插件清单
│   └── init.js           # Settings 行：两个输入框、按钮、模型下拉、状态文本
└── node_modules/jsonc-parser  # 内置依赖，保留 opencode.json 的注释与格式
```

## Base URL 归一化

- `192.168.1.2:1234` → `http://192.168.1.2:1234/v1`
- 末尾的 `/chat/completions`、`/models` 会被去掉
- 只接受 `http://` 或 `https://`

## 保存后的生效方式

保存只修改 `opencode.json`，正在运行的 OpenCode 需要重启 Desktop，或执行 `opencode reload` 后加载新的 `providers.<id>`。
