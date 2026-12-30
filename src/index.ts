// @ts-nocheck
/**
 * OpenAI Compatible provider settings plugin (multi-service + round-robin polling).
 *
 * - Manages a list of OpenAI-compatible services (baseURL / API key / discovered models).
 * - Writes each enabled service into the global OpenCode config under `providers.<id>`.
 * - Optionally starts a loopback round-robin gateway and exposes it as a single pool provider
 *   (`providers.<poolID>`), rotating every request across the enabled services that offer the model.
 */
import { Plugin } from "@opencode/plugin"
import { OpenAICompatibleRpc } from "./rpc.ts"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import {
  deriveProviderID,
  deriveProviderName,
  existingProviders,
  fetchModels,
  normalizeBaseURL,
  testConnection,
} from "./core.ts"
import type { ExistingProvider } from "./core.ts"
import {
  emptyStore,
  normalizeModelList,
  parseSettings,
  poolEligibleServices,
  sanitizeProviderID,
  serializeStore,
  validPort,
} from "./store.ts"
import type { SettingsStore, StoredModel, StoredService } from "./store.ts"
import { reconcileConfigText } from "./sync.ts"
import { createPoolGateway } from "./gateway.ts"

function errorText(err: unknown): string {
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

function pickModel(models: StoredModel[], preferred: unknown): string {
  const want = typeof preferred === "string" ? preferred.trim() : ""
  if (want && models.some((m) => m.id === want)) return want
  return models.length > 0 ? models[0].id : want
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

function newServiceID(): string {
  return `svc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function serviceSavedInConfig(service: StoredService, providers: Record<string, ExistingProvider | undefined>): boolean {
  const entry = providers[service.providerID]
  if (!entry) return false
  if (entry.package && entry.package !== "@opencode/ai/providers/openai-compatible") return false
  const url = String(entry.settings?.baseURL || "").replace(/\/+$/, "")
  if (url !== service.baseURL.replace(/\/+$/, "")) return false
  const ids = entry.models && typeof entry.models === "object" ? Object.keys(entry.models) : []
  return service.models.length > 0 && service.models.every((m) => ids.includes(m.id))
}

function deriveServiceProviderID(
  baseURL: string,
  store: SettingsStore,
  ownID: string,
  providers: Record<string, ExistingProvider | undefined>,
): string {
  const base = deriveProviderID(baseURL)
  const normalized = baseURL.replace(/\/+$/, "")
  let candidate = base
  for (let i = 0; i < 100; i++) {
    if (i > 0) candidate = `${base}-${i + 1}`
    if (candidate === store.polling.poolProviderID) continue
    if (store.services.some((s) => s.id !== ownID && s.providerID === candidate)) continue
    const entry = providers[candidate]
    if (!entry) return candidate
    const entryURL = typeof entry.settings?.baseURL === "string" ? entry.settings.baseURL.replace(/\/+$/, "") : ""
    if (!entryURL) return candidate
    if (entryURL === normalized) return candidate
  }
  throw new Error("无法生成唯一的提供商 ID")
}

function importLegacyProvider(providers: Record<string, ExistingProvider>): StoredService | null {
  for (const [id, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object") continue
    if (id === "compat-pool") continue
    const baseURL = typeof entry.settings?.baseURL === "string" ? entry.settings.baseURL.trim() : ""
    if (!baseURL) continue
    if (entry.package && entry.package !== "@opencode/ai/providers/openai-compatible") continue
    const models = normalizeModelList(
      Object.entries(entry.models && typeof entry.models === "object" ? entry.models : {}).map(([mid, m]) => ({
        id: mid,
        name: m && typeof m === "object" && typeof (m as { name?: unknown }).name === "string" && (m as { name: string }).name
          ? (m as { name: string }).name
          : mid,
      })),
    )
    if (models.length === 0) continue
    const now = new Date().toISOString()
    return {
      id: newServiceID(),
      name: typeof entry.name === "string" && entry.name ? entry.name : deriveProviderName(baseURL),
      providerID: sanitizeProviderID(id) || "compat-imported",
      baseURL,
      apiKey: typeof entry.settings?.apiKey === "string" ? entry.settings.apiKey : "",
      model: models[0].id,
      models,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
  }
  return null
}

export default Plugin.define({
  id: "openai-compatible",
  async setup(ctx) {
    const options = ((ctx.options ?? {}) as Record<string, unknown>) || {}
    const timeoutMs =
      typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 15000
    const configPath = resolveConfigPath(options.configPath)
    const settingsFile = settingsFilePath()

    let mutationQueue: Promise<unknown> = Promise.resolve()
    function serialize<T>(task: () => Promise<T>): Promise<T> {
      const run = mutationQueue.then(task, task)
      mutationQueue = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    }

    function readConfigText(): string {
      return existsSync(configPath) ? readFileSync(configPath, "utf8") : ""
    }

    function readStoreRaw(): { store: SettingsStore; migrated: boolean; existed: boolean; ok: boolean } {
      try {
        if (!existsSync(settingsFile)) return { store: emptyStore(), migrated: false, existed: false, ok: true }
        const raw = JSON.parse(readFileSync(settingsFile, "utf8"))
        const parsed = parseSettings(raw)
        return { store: parsed.store, migrated: parsed.migrated, existed: true, ok: true }
      } catch (err) {
        logLine(configPath, `read settings failed: ${errorText(err)}`)
        return { store: emptyStore(), migrated: false, existed: true, ok: false }
      }
    }

    function readStore(): SettingsStore {
      return readStoreRaw().store
    }

    function writeStore(store: SettingsStore): void {
      mkdirSync(dirname(settingsFile), { recursive: true })
      const tmp = `${settingsFile}.tmp`
      writeFileSync(tmp, serializeStore(store), { mode: 0o600 })
      renameSync(tmp, settingsFile)
    }

    const gateway = createPoolGateway({
      getServices: () => poolEligibleServices(readStore()),
      getPoolID: () => readStore().polling.poolProviderID,
      log: (line) => logLine(configPath, `gateway: ${line}`),
      timeoutMs: 180000,
    })

    type ServiceView = {
      id: string
      name: string
      providerID: string
      baseURL: string
      apiKey: string
      model: string
      enabled: boolean
      saved: boolean
      models: StoredModel[]
      updatedAt: string
    }

    type StateView = {
      configPath: string
      activeServiceId: string
      services: ServiceView[]
      polling: {
        enabled: boolean
        poolProviderID: string
        port: number
        strategy: string
        poolURL: string
      }
      gateway: {
        running: boolean
        port: number
        external: boolean
        error: string
        routes: { providerID: string; count: number; lastError: string }[]
      }
    }

    function collectState(): { state: StateView; configError: string } {
      const store = readStore()
      let text = ""
      let configError = ""
      try {
        text = readConfigText()
      } catch (err) {
        configError = errorText(err)
      }
      const providers = existingProviders(text)
      const gw = gateway.status()
      const routes = gateway.stats()
      const services: ServiceView[] = store.services.map((s) => ({
        id: s.id,
        name: s.name || s.providerID,
        providerID: s.providerID,
        baseURL: s.baseURL,
        apiKey: s.apiKey,
        model: s.model,
        enabled: s.enabled,
        saved: serviceSavedInConfig(s, providers),
        models: s.models.map((m) => ({ id: m.id, name: m.name })),
        updatedAt: s.updatedAt,
      }))
      const poolURL = store.polling.enabled && gw.running ? `http://127.0.0.1:${gw.port}/v1` : ""
      return {
        configError,
        state: {
          configPath,
          activeServiceId: store.activeServiceId,
          services,
          polling: {
            enabled: store.polling.enabled,
            poolProviderID: store.polling.poolProviderID,
            port: store.polling.port,
            strategy: "round-robin",
            poolURL,
          },
          gateway: {
            running: gw.running,
            port: gw.port,
            external: gw.external,
            error: gw.error,
            routes: routes.map((r) => ({ providerID: r.providerID, count: r.count, lastError: r.lastError })),
          },
        },
      }
    }

    function fallbackState(): StateView {
      const store = emptyStore()
      const gw = gateway.status()
      return {
        configPath,
        activeServiceId: "",
        services: [],
        polling: {
          enabled: store.polling.enabled,
          poolProviderID: store.polling.poolProviderID,
          port: store.polling.port,
          strategy: "round-robin",
          poolURL: "",
        },
        gateway: { running: gw.running, port: gw.port, external: gw.external, error: gw.error, routes: [] },
      }
    }

    function respond(ok: boolean, msg: string): { ok: boolean; message: string; state: StateView } {
      let state: StateView
      try {
        state = collectState().state
      } catch (err) {
        logLine(configPath, `collect state failed: ${errorText(err)}`)
        state = fallbackState()
      }
      return { ok, message: msg, state }
    }

    async function prepareGateway(store: SettingsStore): Promise<string> {
      if (!store.polling.enabled) return ""
      try {
        await gateway.start(store.polling.port)
        return ""
      } catch (err) {
        store.polling.enabled = false
        return errorText(err)
      }
    }

    /** Persists the store, keeps the gateway and opencode.json providers in sync. */
    async function commit(next: SettingsStore, staleFrom: SettingsStore): Promise<{ ok: boolean; message: string }> {
      const gatewayError = await prepareGateway(next)
      if (!next.polling.enabled) {
        try {
          await gateway.stop()
        } catch {
          // Stopping an already closed server is harmless.
        }
      }
      next.updatedAt = new Date().toISOString()
      writeStore(next)

      const gw = gateway.status()
      const poolURL = next.polling.enabled && gw.running ? `http://127.0.0.1:${gw.port}/v1` : ""
      const text = readConfigText()
      const staleIDs = [...staleFrom.services.map((s) => s.providerID), staleFrom.polling.poolProviderID]
      const sync = reconcileConfigText(text, next, poolURL, staleIDs)
      if (sync.changed) {
        if (existsSync(configPath)) backupConfig(configPath, text)
        writeConfigAtomic(configPath, sync.text)
      }
      logLine(
        configPath,
        `commit gateway=${gw.running ? `127.0.0.1:${gw.port}${gw.external ? " (reused)" : ""}` : "off"} pool=${poolURL || "-"} upserted=[${sync.upserted.join(",")}] removed=[${sync.removed.join(",")}] services=${next.services.length} polling=${next.polling.enabled}`,
      )
      if (gatewayError) return { ok: false, message: `轮询网关启动失败：${gatewayError}` }
      return { ok: true, message: "" }
    }

    async function opSaveService(input: any): Promise<{ ok: boolean; message: string }> {
      try {
        const endpoint = normalizeBaseURL(input && typeof input.baseURL === "string" ? input.baseURL : "")
        const store = readStore()
        const existingID = input && typeof input.id === "string" ? input.id.trim() : ""
        const existing = existingID ? store.services.find((s) => s.id === existingID) : undefined
        if (existingID && !existing) throw new Error(`服务不存在：${existingID}`)

        const apiKey = input && typeof input.apiKey === "string" ? input.apiKey.trim() : existing?.apiKey || ""
        const models = await fetchModels(endpoint, apiKey || undefined, timeoutMs)
        const modelList: StoredModel[] = models.map((m) => ({ id: m.id, name: m.name }))

        const text = readConfigText()
        const providers = existingProviders(text)
        const serviceID = existing?.id || newServiceID()
        let providerID = existing?.providerID || ""
        const requested = input && typeof input.providerID === "string" ? input.providerID.trim() : ""
        if (requested) {
          const sanitized = sanitizeProviderID(requested)
          if (!sanitized) throw new Error(`提供商 ID 不合法：${requested}`)
          if (store.services.some((s) => s.id !== serviceID && s.providerID === sanitized)) {
            throw new Error(`提供商 ID 已被其他服务使用：${sanitized}`)
          }
          if (sanitized === store.polling.poolProviderID) {
            throw new Error(`提供商 ID 不能与轮询池 ID 相同：${sanitized}`)
          }
          providerID = sanitized
        } else if (!providerID) {
          providerID = deriveServiceProviderID(endpoint.baseURL, store, serviceID, providers)
        }

        const now = new Date().toISOString()
        const preferredModel = input && typeof input.model === "string" ? input.model : existing?.model
        const nextService: StoredService = {
          id: serviceID,
          name: existing?.name || deriveProviderName(endpoint.baseURL),
          providerID,
          baseURL: endpoint.baseURL,
          apiKey,
          model: pickModel(modelList, preferredModel),
          models: modelList,
          enabled: existing?.enabled ?? true,
          createdAt: existing?.createdAt || now,
          updatedAt: now,
        }
        const services = existing
          ? store.services.map((s) => (s.id === serviceID ? nextService : s))
          : [...store.services, nextService]
        const next: SettingsStore = { ...store, services, activeServiceId: serviceID }
        const result = await commit(next, store)
        const baseMsg = `${existing ? "已更新" : "已保存"}服务 ${providerID}（${modelList.length} 个模型，${endpoint.baseURL}）`
        if (!result.ok) return { ok: false, message: `${baseMsg}，但${result.message}` }
        const pollingNote = next.polling.enabled
          ? "；轮询池已同步该服务的模型"
          : "；重启 OpenCode 或执行 opencode reload 后生效"
        return { ok: true, message: `${baseMsg}${pollingNote}` }
      } catch (err) {
        return { ok: false, message: errorText(err) }
      }
    }

    async function opSetEnabled(input: any): Promise<{ ok: boolean; message: string }> {
      try {
        const id = input && typeof input.id === "string" ? input.id.trim() : ""
        if (typeof (input && input.enabled) !== "boolean") throw new Error("缺少 enabled 参数")
        const store = readStore()
        const target = store.services.find((s) => s.id === id)
        if (!target) throw new Error(`服务不存在：${id}`)
        if (target.enabled === input.enabled) {
          return { ok: true, message: input.enabled ? `服务 ${target.providerID} 已处于启用状态` : `服务 ${target.providerID} 已处于停用状态` }
        }
        const now = new Date().toISOString()
        const next: SettingsStore = {
          ...store,
          services: store.services.map((s) => (s.id === id ? { ...s, enabled: input.enabled, updatedAt: now } : s)),
        }
        const result = await commit(next, store)
        const msg = input.enabled
          ? `已启用服务 ${target.providerID}（${target.models.length} 个模型）`
          : `已停用服务 ${target.providerID}，并已从 OpenCode 配置移除`
        if (!result.ok) return { ok: false, message: `${msg}；但${result.message}` }
        const note = next.polling.enabled
          ? "；轮询池已同步"
          : "；重启 OpenCode 或执行 opencode reload 后生效"
        return { ok: true, message: `${msg}${note}` }
      } catch (err) {
        return { ok: false, message: errorText(err) }
      }
    }

    async function opRemoveService(input: any): Promise<{ ok: boolean; message: string }> {
      try {
        const id = input && typeof input.id === "string" ? input.id.trim() : ""
        const store = readStore()
        const target = store.services.find((s) => s.id === id)
        if (!target) throw new Error(`服务不存在：${id}`)
        const services = store.services.filter((s) => s.id !== id)
        const activeServiceId = store.activeServiceId === id ? services[0]?.id || "" : store.activeServiceId
        const next: SettingsStore = { ...store, services, activeServiceId }
        const result = await commit(next, store)
        const msg = `已移除服务 ${target.providerID}`
        if (!result.ok) return { ok: false, message: `${msg}；但${result.message}` }
        const note = next.polling.enabled
          ? "；轮询池已同步"
          : "；重启 OpenCode 或执行 opencode reload 后生效"
        return { ok: true, message: `${msg}${note}` }
      } catch (err) {
        return { ok: false, message: errorText(err) }
      }
    }

    async function opSetPolling(input: any): Promise<{ ok: boolean; message: string }> {
      try {
        const store = readStore()
        const next: SettingsStore = { ...store, polling: { ...store.polling } }
        if (input && typeof input.enabled === "boolean") next.polling.enabled = input.enabled
        if (input && typeof input.poolProviderID === "string" && input.poolProviderID.trim()) {
          const id = sanitizeProviderID(input.poolProviderID)
          if (!id) throw new Error(`轮询池提供商 ID 不合法：${input.poolProviderID}`)
          if (store.services.some((s) => s.providerID === id)) {
            throw new Error(`轮询池 ID 不能与服务提供商 ID 相同：${id}`)
          }
          next.polling.poolProviderID = id
        }
        if (input && (typeof input.port === "string" || typeof input.port === "number")) {
          const raw = typeof input.port === "string" ? input.port.trim() : input.port
          if (raw !== "") {
            const port = validPort(raw)
            if (!port) throw new Error("端口必须是 1024-65535 之间的整数")
            next.polling.port = port
          }
        }

        const result = await commit(next, store)
        if (!result.ok) return { ok: false, message: result.message }
        if (next.polling.enabled) {
          const gw = gateway.status()
          const poolURL = gw.running ? `http://127.0.0.1:${gw.port}/v1` : ""
          const enabledCount = next.services.filter((s) => s.enabled && s.models.length > 0).length
          let msg = `已开启轮询：池提供商 ${next.polling.poolProviderID} → ${poolURL}（启用服务 ${enabledCount} 个）`
          if (gw.external) msg += "，复用已在运行的轮询网关"
          if (enabledCount === 0) msg += "；当前没有已启用的服务，轮询池暂无可用模型"
          msg += "；重启 OpenCode 或执行 opencode reload 后生效"
          return { ok: true, message: msg }
        }
        return {
          ok: true,
          message: `已关闭轮询并移除池提供商 ${store.polling.poolProviderID}；重启 OpenCode 或执行 opencode reload 后生效`,
        }
      } catch (err) {
        return { ok: false, message: errorText(err) }
      }
    }

    // Startup: migrate the v1 single-service store, import an existing provider when no store exists,
    // restart the gateway when polling was left enabled, and reconcile opencode.json.
    try {
      const raw = readStoreRaw()
      if (!raw.ok) {
        logLine(configPath, "settings.json unreadable; leaving config untouched until the next change")
      } else {
        let store = raw.store
        let touched = raw.migrated
        if (!raw.existed) {
          const imported = importLegacyProvider(existingProviders(readConfigText()))
          if (imported) {
            store = { ...emptyStore(), services: [imported], activeServiceId: imported.id }
            touched = true
          }
        }
        let gatewayError = ""
        if (store.polling.enabled) {
          gatewayError = await prepareGateway(store)
          if (gatewayError) {
            touched = true
            logLine(configPath, `gateway start failed: ${gatewayError}`)
          }
        }
        if (touched) writeStore(store)
        if (raw.existed || touched) {
          const gw = gateway.status()
          const poolURL = store.polling.enabled && gw.running ? `http://127.0.0.1:${gw.port}/v1` : ""
          const text = readConfigText()
          const staleIDs = [...store.services.map((s) => s.providerID), store.polling.poolProviderID]
          const sync = reconcileConfigText(text, store, poolURL, staleIDs)
          if (sync.changed) {
            if (existsSync(configPath)) backupConfig(configPath, text)
            writeConfigAtomic(configPath, sync.text)
            logLine(
              configPath,
              `startup sync upserted=[${sync.upserted.join(",")}] removed=[${sync.removed.join(",")}]`,
            )
          }
        }
      }
    } catch (err) {
      logLine(configPath, `startup init failed: ${errorText(err)}`)
    }

    function endpointFromInput(input: any) {
      return normalizeBaseURL(input && input.baseURL !== undefined ? input.baseURL : "")
    }

    function keyFromInput(input: any): string {
      return input && typeof input.apiKey === "string" ? input.apiKey.trim() : ""
    }

    await ctx.rpc.register(OpenAICompatibleRpc, {
      getState: async () => {
        const { state, configError } = collectState()
        const enabledCount = state.services.filter((s) => s.enabled).length
        let message = ""
        if (state.services.length === 0) {
          message = "尚未添加服务：填写 Base URL 与 API Key 后识别模型并保存"
          if (configError) message = `无法读取配置文件 ${configPath}：${configError}`
        } else {
          message = `已配置 ${state.services.length} 个服务（启用 ${enabledCount} 个）`
          if (state.polling.enabled) {
            message += state.gateway.running
              ? `；轮询池运行于 ${state.polling.poolURL}`
              : `；轮询已开启但网关未运行${state.gateway.error ? `：${state.gateway.error}` : ""}`
          }
        }
        return { ok: true, message, state }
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
          return { ok: false, message: errorText(err), baseURL, modelsURL, models: [] }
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
          return { ok: false, message: errorText(err), baseURL, model, reply: "", latencyMs: 0, totalTokens: 0 }
        }
      },
      saveService: async (input) => {
        const result = await serialize(() => opSaveService(input))
        return respond(result.ok, result.message)
      },
      removeService: async (input) => {
        const result = await serialize(() => opRemoveService(input))
        return respond(result.ok, result.message)
      },
      setEnabled: async (input) => {
        const result = await serialize(() => opSetEnabled(input))
        return respond(result.ok, result.message)
      },
      setPolling: async (input) => {
        const result = await serialize(() => opSetPolling(input))
        return respond(result.ok, result.message)
      },
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "openai-compatible",
        description:
          "Manage multiple OpenAI-compatible services and an optional round-robin pool: discover models from GET {baseURL}/models, test a chat completion, save/remove/toggle services in the global OpenCode config, and enable or disable polling.",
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
            return { content: models.map((m) => `${m.id} (${m.name})`).join("\n") }
          } catch (err) {
            return { content: "Error: " + errorText(err) }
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
            return { content: "Error: " + errorText(err) }
          }
        },
      })

      editor.add({
        name: "save",
        description:
          "Discover models from an OpenAI-compatible endpoint and add it as a service (or update the service given by `id`). Writes providers.<providerID> to the global OpenCode config; when polling is on, the pool provider is updated too.",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Existing service ID to update; omit to add a new service." },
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
          const result = await serialize(() => opSaveService(input))
          return { content: result.ok ? result.message : "Error: " + result.message }
        },
      })

      editor.add({
        name: "toggle",
        description: "Enable or disable a saved OpenAI-compatible service by its service id (from `state`). Disabled services are removed from the OpenCode config but keep their models.",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Service id." },
            enabled: { type: "boolean", description: "true to enable, false to disable." },
          },
          required: ["id", "enabled"],
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async (input) => {
          const result = await serialize(() => opSetEnabled(input))
          return { content: result.ok ? result.message : "Error: " + result.message }
        },
      })

      editor.add({
        name: "remove",
        description: "Remove a saved OpenAI-compatible service by its service id and delete its provider from the OpenCode config.",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Service id." },
          },
          required: ["id"],
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async (input) => {
          const result = await serialize(() => opRemoveService(input))
          return { content: result.ok ? result.message : "Error: " + result.message }
        },
      })

      editor.add({
        name: "polling",
        description:
          "Enable or disable round-robin polling across the enabled OpenAI-compatible services. When enabled, a local loopback gateway is started and exposed as the pool provider (default compat-pool), so each request rotates to the next enabled service that offers the requested model, failing over on 429/5xx/network errors.",
        input: {
          type: "object",
          properties: {
            enabled: { type: "boolean", description: "true to enable polling, false to disable." },
            port: { type: "string", description: "Preferred local port 1024-65535 (optional, e.g. \"17870\")." },
            poolProviderID: { type: "string", description: "Provider ID of the pool (optional, default compat-pool)." },
          },
          required: ["enabled"],
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async (input) => {
          const result = await serialize(() => opSetPolling(input))
          return { content: result.ok ? result.message : "Error: " + result.message }
        },
      })

      editor.add({
        name: "state",
        description: "Show all saved OpenAI-compatible services, the polling/gateway status, and per-service route counters.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        options: { namespace: "openai-compatible", codemode: true },
        execute: async () => {
          const { state } = collectState()
          const lines: string[] = []
          lines.push(`config: ${state.configPath}`)
          lines.push(`polling: enabled=${state.polling.enabled} poolID=${state.polling.poolProviderID} port=${state.polling.port} poolURL=${state.polling.poolURL || "-"}`)
          lines.push(`gateway: running=${state.gateway.running} port=${state.gateway.port} external=${state.gateway.external}${state.gateway.error ? ` error=${state.gateway.error}` : ""}`)
          if (state.gateway.routes.length) {
            lines.push(
              "routes: " +
                state.gateway.routes
                  .map((r) => `${r.providerID}=${r.count}${r.lastError ? ` (lastError: ${r.lastError})` : ""}`)
                  .join("; "),
            )
          }
          if (state.services.length === 0) lines.push("services: (none)")
          for (const s of state.services) {
            lines.push(
              `service id=${s.id} provider=${s.providerID} enabled=${s.enabled} saved=${s.saved} models=${s.models.length} url=${s.baseURL}`,
            )
          }
          return { content: lines.join("\n") }
        },
      })
    })

    return async () => {
      try {
        await gateway.stop()
      } catch (err) {
        logLine(configPath, `gateway shutdown failed: ${errorText(err)}`)
      }
    }
  },
})
