// @ts-nocheck
/**
 * OpenAI Compatible provider settings plugin.
 *
 * Discovers models from an OpenAI-compatible endpoint (GET {baseURL}/models),
 * runs a minimal chat completion as a connection test, and writes the chosen
 * provider into the global OpenCode config under `providers.<id>`.
 */
import { Plugin } from "@opencode/plugin"
import { OpenAICompatibleRpc } from "./rpc.ts"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  buildProviderEntry,
  deriveProviderName,
  existingProviders,
  fetchModels,
  normalizeBaseURL,
  removeProvider,
  resolveProviderID,
  testConnection,
  upsertProvider,
} from "./core.ts"

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function globalConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? join(xdg, "opencode") : join(homedir(), ".config", "opencode")
}

function resolveConfigPath(option: unknown): string {
  if (typeof option === "string" && option.trim()) return option
  const dir = globalConfigDir()
  const json = join(dir, "opencode.json")
  const jsonc = join(dir, "opencode.jsonc")
  if (existsSync(json)) return json
  if (existsSync(jsonc)) return jsonc
  return json
}

function settingsFilePath(): string {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(dataHome, "opencode", "openai-compatible", "settings.json")
}

function normalizeModelList(raw: unknown): { id: string; name: string }[] {
  if (!Array.isArray(raw)) return []
  const out: { id: string; name: string }[] = []
  for (const row of raw) {
    if (!row || typeof row !== "object") continue
    const id = typeof row.id === "string" ? row.id.trim() : ""
    if (!id || out.some((m) => m.id === id)) continue
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : id
    out.push({ id, name })
  }
  return out
}

function readSettings(): {
  baseURL: string
  apiKey: string
  providerID: string
  model: string
  models: { id: string; name: string }[]
} {
  const empty = { baseURL: "", apiKey: "", providerID: "", model: "", models: [] }
  try {
    const file = settingsFilePath()
    if (!existsSync(file)) return empty
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty
    return {
      baseURL: typeof parsed.baseURL === "string" ? parsed.baseURL : "",
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
      providerID: typeof parsed.providerID === "string" ? parsed.providerID : "",
      model: typeof parsed.model === "string" ? parsed.model : "",
      models: normalizeModelList(parsed.models),
    }
  } catch {
    return empty
  }
}

function writeSettings(data: {
  baseURL: string
  apiKey: string
  providerID: string
  model: string
  models: { id: string; name: string }[]
}): void {
  const file = settingsFilePath()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  const payload = { ...data, updatedAt: new Date().toISOString() }
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 })
  renameSync(tmp, file)
}

function pickModel(models: { id: string; name: string }[], preferred: unknown): string {
  const want = typeof preferred === "string" ? preferred.trim() : ""
  if (want && models.some((m) => m.id === want)) return want
  return models.length > 0 ? models[0].id : want
}

function findExistingCompatible(
  providers: Record<string, any>,
): { providerID: string; baseURL: string; apiKey: string; models: { id: string; name: string }[] } | null {
  for (const [id, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object") continue
    const baseURL = typeof entry.settings?.baseURL === "string" ? entry.settings.baseURL.trim() : ""
    if (!baseURL) continue
    if (entry.package && entry.package !== "@opencode/ai/providers/openai-compatible") continue
    const models = normalizeModelList(
      Object.entries(entry.models && typeof entry.models === "object" ? entry.models : {}).map(([mid, m]) => ({
        id: mid,
        name: m && typeof m === "object" && typeof m.name === "string" && m.name ? m.name : mid,
      })),
    )
    return {
      providerID: id,
      baseURL,
      apiKey: typeof entry.settings?.apiKey === "string" ? entry.settings.apiKey : "",
      models,
    }
  }
  return null
}

function writeConfigAtomic(configPath: string, nextText: string): void {
  const text = nextText.endsWith("\n") ? nextText : `${nextText}\n`
  mkdirSync(dirname(configPath), { recursive: true })
  const tmp = `${configPath}.openai-compatible.tmp`
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, configPath)
}

function backupConfig(configPath: string, previousText: string): void {
  try {
    writeFileSync(`${configPath}.bak-openai-compatible`, previousText, "utf8")
  } catch {
    // A failed backup must not leave a half-written config behind.
  }
}

function logLine(configPath: string, text: string): void {
  try {
    appendFileSync(join(dirname(configPath), "openai-compatible.log"), `${new Date().toISOString()} ${text}\n`)
  } catch {
    // Logging must never break the plugin.
  }
}

export default Plugin.define({
  id: "openai-compatible",
  async setup(ctx) {
    const options = ((ctx.options ?? {}) as Record<string, unknown>) || {}
    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 15000
    const configPath = resolveConfigPath(options.configPath)

    function readConfigText(): string {
      return existsSync(configPath) ? readFileSync(configPath, "utf8") : ""
    }

    function endpointFromInput(input: any) {
      return normalizeBaseURL(input && input.baseURL !== undefined ? input.baseURL : "")
    }

    function keyFromInput(input: any): string {
      return input && typeof input.apiKey === "string" ? input.apiKey.trim() : ""
    }

    await ctx.rpc.register(OpenAICompatibleRpc, {
      getState: async () => {
        const settings = readSettings()
        let text = ""
        try {
          text = readConfigText()
        } catch (err) {
          return {
            ok: false,
            message: `无法读取配置文件 ${configPath}：${message(err)}`,
            baseURL: settings.baseURL,
            apiKey: settings.apiKey,
            providerID: settings.providerID,
            model: settings.model,
            configPath,
            models: settings.models,
          }
        }
        const providers = existingProviders(text)
        const saved = !!(
          settings.providerID &&
          providers[settings.providerID] &&
          String(providers[settings.providerID]?.settings?.baseURL || "").replace(/\/+$/, "") ===
            settings.baseURL.replace(/\/+$/, "")
        )
        if (saved) {
          const models = settings.models.length > 0 ? settings.models : []
          return {
            ok: true,
            message: `已保存：${settings.providerID} → ${settings.baseURL}（${Object.keys(providers[settings.providerID]?.models || {}).length} 个模型）`,
            baseURL: settings.baseURL,
            apiKey: settings.apiKey,
            providerID: settings.providerID,
            model: pickModel(models, settings.model),
            configPath,
            models,
          }
        }
        if (!settings.baseURL) {
          const found = findExistingCompatible(providers)
          if (found) {
            return {
              ok: true,
              message: `已从现有配置读取提供商 ${found.providerID}`,
              baseURL: found.baseURL,
              apiKey: found.apiKey,
              providerID: found.providerID,
              model: pickModel(found.models, ""),
              configPath,
              models: found.models,
            }
          }
        }
        return {
          ok: true,
          message: settings.baseURL ? "已读取上次填写的内容（尚未保存到配置）" : "",
          baseURL: settings.baseURL,
          apiKey: settings.apiKey,
          providerID: settings.providerID,
          model: settings.model,
          configPath,
          models: settings.models,
        }
      },
      discover: async (input) => {
        let baseURL = ""
        let modelsURL = ""
        try {
          const endpoint = endpointFromInput(input)
          baseURL = endpoint.baseURL
          modelsURL = endpoint.modelsURL
          const models = await fetchModels(endpoint, keyFromInput(input) || undefined, timeoutMs)
          logLine(configPath, `discover ${modelsURL} -> ${models.length} model(s)`)
          return {
            ok: true,
            message: `发现 ${models.length} 个模型`,
            baseURL,
            modelsURL,
            models: models.map((m) => ({ id: m.id, name: m.name })),
          }
        } catch (err) {
          return { ok: false, message: message(err), baseURL, modelsURL, models: [] }
        }
      },
      test: async (input) => {
        let baseURL = ""
        let model = ""
        try {
          const endpoint = endpointFromInput(input)
          baseURL = endpoint.baseURL
          const apiKey = keyFromInput(input)
          model = input && typeof input.model === "string" ? input.model.trim() : ""
          if (!model) {
            const models = await fetchModels(endpoint, apiKey || undefined, timeoutMs)
            model = models[0].id
          }
          const result = await testConnection(endpoint, apiKey || undefined, model, timeoutMs)
          logLine(configPath, `test ${endpoint.chatURL} model=${model} latency=${result.latencyMs}ms`)
          return {
            ok: true,
            message: `测试通过：${result.model} 回复“${result.reply || "（空）"}” · ${result.latencyMs} ms · ${result.totalTokens} tokens`,
            baseURL: result.baseURL,
            model: result.model,
            reply: result.reply,
            latencyMs: result.latencyMs,
            totalTokens: result.totalTokens,
          }
        } catch (err) {
          return { ok: false, message: message(err), baseURL, model, reply: "", latencyMs: 0, totalTokens: 0 }
        }
      },
      save: async (input) => {
        let baseURL = ""
        let providerID = ""
        try {
          const endpoint = endpointFromInput(input)
          baseURL = endpoint.baseURL
          const apiKey = keyFromInput(input)
          const models = await fetchModels(endpoint, apiKey || undefined, timeoutMs)
          const text = readConfigText()
          const providers = existingProviders(text)
          const resolved = resolveProviderID(
            endpoint.baseURL,
            input && typeof input.providerID === "string" ? input.providerID : undefined,
            providers,
          )
          providerID = resolved.providerID
          const existing = providers[providerID]
          const sameEndpointAsExisting =
            !!existing && String(existing.settings?.baseURL || "").replace(/\/+$/, "") === endpoint.baseURL
          const requestedName = input && typeof input.providerID === "string" ? input.providerID.trim() : ""
          const name =
            sameEndpointAsExisting && typeof existing?.name === "string" && existing.name
              ? existing.name
              : requestedName
                ? providerID
                : deriveProviderName(endpoint.baseURL)
          const entry = buildProviderEntry({ name, baseURL: endpoint.baseURL, apiKey, existing, models })
          const next = upsertProvider(text, providerID, entry)
          if (existsSync(configPath)) backupConfig(configPath, text)
          writeConfigAtomic(configPath, next)
          const modelList = models.map((m) => ({ id: m.id, name: m.name }))
          const selected = pickModel(modelList, input && input.model)
          writeSettings({ baseURL: endpoint.baseURL, apiKey, providerID, model: selected, models: modelList })
          logLine(configPath, `save provider=${providerID} models=${models.length} path=${configPath}`)
          return {
            ok: true,
            message: `已保存提供商 ${providerID}（${models.length} 个模型）到 ${configPath}；重启 OpenCode 或执行 opencode reload 后生效。`,
            providerID,
            baseURL: endpoint.baseURL,
            configPath,
            models: modelList,
          }
        } catch (err) {
          return { ok: false, message: message(err), providerID, baseURL, configPath, models: [] }
        }
      },
      remove: async (input) => {
        const providerID = input && typeof input.providerID === "string" ? input.providerID.trim() : ""
        let baseURL = ""
        try {
          if (!providerID) throw new Error("提供商 ID 不能为空")
          const text = readConfigText()
          const result = removeProvider(text, providerID)
          if (!result.removed) throw new Error(`配置中没有提供商 ${providerID}`)
          if (existsSync(configPath)) backupConfig(configPath, text)
          writeConfigAtomic(configPath, result.text)
          const settings = readSettings()
          if (settings.providerID === providerID) {
            writeSettings({ ...settings, providerID: "", baseURL: settings.baseURL, model: settings.model })
            baseURL = settings.baseURL
          }
          logLine(configPath, `remove provider=${providerID}`)
          return {
            ok: true,
            message: `已从 ${configPath} 移除提供商 ${providerID}；重启 OpenCode 或执行 opencode reload 后生效。`,
            providerID,
            baseURL,
            configPath,
            models: [],
          }
        } catch (err) {
          return { ok: false, message: message(err), providerID, baseURL, configPath, models: [] }
        }
      },
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "openai-compatible",
        description:
          "Configure an OpenAI-compatible provider: discover models from GET {baseURL}/models, test a chat completion, and save the provider to the global OpenCode config.",
      })

      editor.add({
        name: "discover",
        description:
          "List model IDs exposed by an OpenAI-compatible endpoint (GET {baseURL}/models). Does not modify any config.",
        input: {
          type: "object",
          properties: {
            baseURL: { type: "string", description: "OpenAI-compatible base URL, e.g. http://host:port/v1" },
            apiKey: { type: "string", description: "API key (optional)." },
          },
          required: ["baseURL"],
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async (input) => {
          try {
            const endpoint = normalizeBaseURL(input.baseURL)
            const models = await fetchModels(endpoint, input.apiKey, timeoutMs)
            return {
              content: models.map((m) => `${m.id} (${m.name})`).join("\n"),
            }
          } catch (err) {
            return { content: "Error: " + message(err) }
          }
        },
      })

      editor.add({
        name: "test",
        description:
          "Send a minimal chat completion (ping) to verify an OpenAI-compatible endpoint, API key and model. Does not modify any config.",
        input: {
          type: "object",
          properties: {
            baseURL: { type: "string", description: "OpenAI-compatible base URL, e.g. http://host:port/v1" },
            apiKey: { type: "string", description: "API key (optional)." },
            model: { type: "string", description: "Model ID; defaults to the first discovered model." },
          },
          required: ["baseURL"],
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async (input) => {
          try {
            const endpoint = normalizeBaseURL(input.baseURL)
            let model = typeof input.model === "string" ? input.model.trim() : ""
            if (!model) {
              const models = await fetchModels(endpoint, input.apiKey, timeoutMs)
              model = models[0].id
            }
            const result = await testConnection(endpoint, input.apiKey, model, timeoutMs)
            return {
              content: `OK model=${result.model} reply=${result.reply || "(empty)"} latency=${result.latencyMs}ms tokens=${result.totalTokens}`,
            }
          } catch (err) {
            return { content: "Error: " + message(err) }
          }
        },
      })

      editor.add({
        name: "save",
        description:
          "Discover models and save an OpenAI-compatible provider to the global OpenCode config (providers.<id>). A backup of the previous config is kept as opencode.json.bak-openai-compatible.",
        input: {
          type: "object",
          properties: {
            baseURL: { type: "string", description: "OpenAI-compatible base URL, e.g. http://host:port/v1" },
            apiKey: { type: "string", description: "API key (optional)." },
            providerID: { type: "string", description: "Provider ID; derived from host:port when omitted." },
            model: { type: "string", description: "Preferred model remembered for the next test." },
          },
          required: ["baseURL"],
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async (input) => {
          try {
            const endpoint = normalizeBaseURL(input.baseURL)
            const models = await fetchModels(endpoint, input.apiKey, timeoutMs)
            const text = readConfigText()
            const providers = existingProviders(text)
            const resolved = resolveProviderID(endpoint.baseURL, input.providerID, providers)
            const existing = providers[resolved.providerID]
            const name =
              existing && String(existing.settings?.baseURL || "").replace(/\/+$/, "") === endpoint.baseURL && existing.name
                ? existing.name
                : input.providerID
                  ? resolved.providerID
                  : deriveProviderName(endpoint.baseURL)
            const entry = buildProviderEntry({ name, baseURL: endpoint.baseURL, apiKey: input.apiKey, existing, models })
            const next = upsertProvider(text, resolved.providerID, entry)
            if (existsSync(configPath)) backupConfig(configPath, text)
            writeConfigAtomic(configPath, next)
            const modelList = models.map((m) => ({ id: m.id, name: m.name }))
            writeSettings({
              baseURL: endpoint.baseURL,
              apiKey: typeof input.apiKey === "string" ? input.apiKey.trim() : "",
              providerID: resolved.providerID,
              model: pickModel(modelList, input.model),
              models: modelList,
            })
            return {
              content: `saved provider=${resolved.providerID} models=${models.length} config=${configPath}`,
            }
          } catch (err) {
            return { content: "Error: " + message(err) }
          }
        },
      })
    })
  },
})
