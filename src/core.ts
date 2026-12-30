import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser"

export type CompatModel = {
  id: string
  name: string
  contextLength?: number
}

export type NormalizedEndpoint = {
  baseURL: string
  modelsURL: string
  chatURL: string
}

export type ExistingModel = {
  name?: string
  type?: string
  limit?: { context?: number; [key: string]: unknown }
  [key: string]: unknown
}

export type ExistingProvider = {
  name?: string
  settings?: { baseURL?: string; apiKey?: string; [key: string]: unknown }
  models?: Record<string, ExistingModel>
  [key: string]: unknown
}

const CHAT_SUFFIX = "/chat/completions"
const MODELS_SUFFIX = "/models"

export function normalizeBaseURL(input: string): NormalizedEndpoint {
  const raw = String(input ?? "").trim()
  if (!raw) throw new Error("Base URL 不能为空")
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(`不是合法的地址：${input}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`仅支持 http/https 地址：${input}`)
  }
  url.username = ""
  url.password = ""
  url.hash = ""
  url.search = ""

  let pathname = url.pathname.replace(/\/+$/, "")
  if (pathname.endsWith(CHAT_SUFFIX)) pathname = pathname.slice(0, -CHAT_SUFFIX.length).replace(/\/+$/, "")
  else if (pathname.endsWith(MODELS_SUFFIX)) pathname = pathname.slice(0, -MODELS_SUFFIX.length).replace(/\/+$/, "")
  if (pathname === "") pathname = "/v1"
  url.pathname = pathname

  const baseURL = url.toString().replace(/\/+$/, "")
  return { baseURL, modelsURL: `${baseURL}/models`, chatURL: `${baseURL}/chat/completions` }
}

export function sanitizeProviderID(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
}

export function deriveProviderID(baseURL: string): string {
  const url = new URL(baseURL)
  const host = sanitizeProviderID(url.hostname) || "endpoint"
  return url.port ? `compat-${host}-${url.port}` : `compat-${host}`
}

export function deriveProviderName(baseURL: string): string {
  const url = new URL(baseURL)
  return url.port ? `${url.hostname}:${url.port}` : url.hostname
}

function sameEndpoint(a: string, b: string): boolean {
  if (a === b) return true
  try {
    const ua = new URL(a)
    const ub = new URL(b)
    return ua.protocol === ub.protocol && ua.host === ub.host && ua.pathname.replace(/\/+$/, "") === ub.pathname.replace(/\/+$/, "")
  } catch {
    return false
  }
}

export function resolveProviderID(
  baseURL: string,
  requested: string | undefined,
  providers: Record<string, ExistingProvider | undefined>,
): { providerID: string; custom: boolean } {
  const raw = String(requested ?? "").trim()
  if (raw) {
    const id = sanitizeProviderID(raw)
    if (!id) throw new Error(`提供商 ID 不合法：${requested}`)
    return { providerID: id, custom: true }
  }
  const candidate = deriveProviderID(baseURL)
  let id = candidate
  let n = 2
  while (providers[id]) {
    const existingURL = providers[id]?.settings?.baseURL
    if (existingURL && sameEndpoint(existingURL, baseURL)) break
    if (!existingURL) break
    id = `${candidate}-${n}`
    n += 1
  }
  return { providerID: id, custom: false }
}

function displayName(id: string): string {
  const tail = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id
  const colon = tail.lastIndexOf(":")
  return colon >= 0 && colon < tail.length - 1 ? tail.slice(colon + 1) : tail
}

export function parseModels(payload: unknown): CompatModel[] {
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray((payload as { models?: unknown })?.models)
        ? ((payload as { models: unknown[] }).models)
        : []
  const models: CompatModel[] = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const id = (row as { id?: unknown }).id
    if (typeof id !== "string" || !id.trim()) continue
    const trimmed = id.trim()
    if (models.some((m) => m.id === trimmed)) continue
    const name = (row as { name?: unknown }).name
    const meta = (row as { meta?: unknown }).meta
    const metaContext = meta && typeof meta === "object" ? (meta as { n_ctx?: unknown }).n_ctx : undefined
    const rawContext =
      (row as { context_length?: unknown }).context_length ??
      (row as { context_window?: unknown }).context_window ??
      metaContext
    const contextLength = typeof rawContext === "number" && rawContext > 0 ? Math.trunc(rawContext) : undefined
    models.push({
      id: trimmed,
      name: typeof name === "string" && name.trim() ? name.trim() : displayName(trimmed),
      ...(contextLength ? { contextLength } : {}),
    })
  }
  if (models.length === 0) {
    throw new Error("未发现可用模型：GET /models 没有返回 id（期望 { data: [{ id }] }）")
  }
  return models
}

export async function fetchModels(
  endpoint: NormalizedEndpoint,
  apiKey: string | undefined,
  timeoutMs: number,
): Promise<CompatModel[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response: Response
    try {
      response = await fetch(endpoint.modelsURL, {
        headers: {
          Accept: "application/json",
          ...(apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {}),
        },
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`GET ${endpoint.modelsURL} 超时（${timeoutMs} ms）`)
      throw new Error(`无法连接 ${endpoint.modelsURL}：${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`GET ${endpoint.modelsURL} 失败：HTTP ${response.status} ${text.slice(0, 200)}`)
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`GET ${endpoint.modelsURL} 返回的不是 JSON：${text.slice(0, 200)}`)
    }
    return parseModels(json)
  } finally {
    clearTimeout(timer)
  }
}

export type TestResult = {
  baseURL: string
  model: string
  reply: string
  latencyMs: number
  totalTokens: number
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text
        }
        return ""
      })
      .filter(Boolean)
      .join("")
  }
  return ""
}

export async function testConnection(
  endpoint: NormalizedEndpoint,
  apiKey: string | undefined,
  model: string,
  timeoutMs: number,
): Promise<TestResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    let response: Response
    try {
      response = await fetch(endpoint.chatURL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(apiKey?.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : {}),
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "Reply with the single word: OK" }],
          max_tokens: 256,
          stream: false,
        }),
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`POST ${endpoint.chatURL} 超时（${timeoutMs} ms）`)
      throw new Error(`无法连接 ${endpoint.chatURL}：${error instanceof Error ? error.message : String(error)}`)
    }
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`POST ${endpoint.chatURL} 失败：HTTP ${response.status} ${text.slice(0, 300)}`)
    }
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`POST ${endpoint.chatURL} 返回的不是 JSON：${text.slice(0, 200)}`)
    }
    const choice = Array.isArray(json?.choices) ? json.choices[0] : undefined
    const reply = contentText(choice?.message?.content ?? choice?.text)
    const total = Number(json?.usage?.total_tokens)
    return {
      baseURL: endpoint.baseURL,
      model: typeof json?.model === "string" && json.model ? json.model : model,
      reply: reply.replace(/\s+/g, " ").trim().slice(0, 120),
      latencyMs: Date.now() - started,
      totalTokens: Number.isFinite(total) ? Math.trunc(total) : 0,
    }
  } finally {
    clearTimeout(timer)
  }
}

export type ProviderEntry = {
  name: string
  package: string
  settings: { baseURL: string; apiKey?: string }
  models: Record<string, ExistingModel>
}

export function buildProviderEntry(input: {
  name: string
  baseURL: string
  apiKey?: string
  existing?: ExistingProvider
  models: CompatModel[]
}): ProviderEntry {
  const existingModels = input.existing?.models ?? {}
  const models: Record<string, ExistingModel> = {}
  for (const model of input.models) {
    const prev = existingModels[model.id] && typeof existingModels[model.id] === "object" ? existingModels[model.id] : {}
    const entry: ExistingModel = {
      ...prev,
      name: typeof prev.name === "string" && prev.name ? prev.name : model.name,
      type: typeof prev.type === "string" && prev.type ? prev.type : "chat",
    }
    if (model.contextLength) {
      entry.limit = { ...(prev.limit && typeof prev.limit === "object" ? prev.limit : {}), context: model.contextLength }
    }
    models[model.id] = entry
  }
  const apiKey = input.apiKey?.trim() || input.existing?.settings?.apiKey || ""
  return {
    name: input.name,
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: input.baseURL,
      ...(apiKey ? { apiKey } : {}),
    },
    models,
  }
}

function parseConfigRoot(text: string): Record<string, unknown> {
  const errors: ParseError[] = []
  const parsed = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length > 0) {
    throw new Error(`配置文件存在 JSONC 语法错误（首个错误位于 offset ${errors[0].offset}），请先修复。`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("配置文件根节点不是 JSON 对象，拒绝覆盖。")
  }
  return parsed as Record<string, unknown>
}

export function existingProviders(text: string): Record<string, ExistingProvider> {
  if (!text.trim()) return {}
  try {
    const parsed = parseConfigRoot(text)
    const providers = parsed.providers
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) return {}
    return providers as Record<string, ExistingProvider>
  } catch {
    return {}
  }
}

export function upsertProvider(text: string, providerID: string, entry: ProviderEntry): string {
  const source = text.trim() ? text : '{\n  "$schema": "https://opencode.ai/config.json"\n}\n'
  const parsed = parseConfigRoot(source)
  const providers = parsed.providers
  if (providers !== undefined && (!providers || typeof providers !== "object" || Array.isArray(providers))) {
    throw new Error("配置文件里的 providers 不是 JSON 对象，拒绝覆盖。")
  }
  const formattingOptions = { tabSize: 2, insertSpaces: true }
  let out = source
  // Remove repeated keys left by earlier hand edits before inserting the fresh entry.
  for (let i = 0; i < 10; i++) {
    const current = parseConfigRoot(out) as { providers?: Record<string, unknown> }
    if (!current.providers || !(providerID in current.providers)) break
    out = applyEdits(out, modify(out, ["providers", providerID], undefined, { formattingOptions }))
  }
  return applyEdits(out, modify(out, ["providers", providerID], entry, { formattingOptions }))
}

function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJSON(item)).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJSON(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value ?? null)
}

export function providerEntryEquals(a: unknown, b: unknown): boolean {
  return canonicalJSON(a) === canonicalJSON(b)
}

export function removeProvider(text: string, providerID: string): { text: string; removed: boolean } {
  if (!text.trim()) return { text, removed: false }
  const parsed = parseConfigRoot(text) as { providers?: Record<string, unknown> }
  if (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) {
    return { text, removed: false }
  }
  if (!(providerID in parsed.providers)) return { text, removed: false }
  let out = text
  let removed = false
  for (let i = 0; i < 10; i++) {
    const current = parseConfigRoot(out) as { providers?: Record<string, unknown> }
    if (!current.providers || !(providerID in current.providers)) break
    out = applyEdits(
      out,
      modify(out, ["providers", providerID], undefined, { formattingOptions: { tabSize: 2, insertSpaces: true } }),
    )
    removed = true
  }
  if (removed) {
    const current = parseConfigRoot(out) as { providers?: Record<string, unknown> }
    if (current.providers && Object.keys(current.providers).length === 0) {
      out = applyEdits(
        out,
        modify(out, ["providers"], undefined, { formattingOptions: { tabSize: 2, insertSpaces: true } }),
      )
    }
  }
  return { text: out, removed }
}
