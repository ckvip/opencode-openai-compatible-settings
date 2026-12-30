export type StoredModel = { id: string; name: string }

export type StoredService = {
  id: string
  name: string
  providerID: string
  baseURL: string
  apiKey: string
  model: string
  models: StoredModel[]
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export type StoredPolling = {
  enabled: boolean
  poolProviderID: string
  port: number
  strategy: "round-robin"
}

export type SettingsStore = {
  version: 2
  activeServiceId: string
  services: StoredService[]
  polling: StoredPolling
  updatedAt: string
}

export const DEFAULT_POOL_PROVIDER = "compat-pool"
export const DEFAULT_POOL_PORT = 17870
export const POOL_API_KEY = "compat-pool"

export function sanitizeProviderID(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
}

function defaultServiceName(baseURL: string): string {
  try {
    const url = new URL(baseURL)
    return url.port ? `${url.hostname}:${url.port}` : url.hostname
  } catch {
    return baseURL
  }
}

export function validPort(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN
  if (!Number.isFinite(n)) return undefined
  const port = Math.trunc(n)
  return port >= 1024 && port <= 65535 ? port : undefined
}

export function normalizeModelList(raw: unknown): StoredModel[] {
  if (!Array.isArray(raw)) return []
  const out: StoredModel[] = []
  for (const row of raw) {
    if (!row || typeof row !== "object") continue
    const id = typeof (row as { id?: unknown }).id === "string" ? (row as { id: string }).id.trim() : ""
    if (!id || out.some((m) => m.id === id)) continue
    const nameRaw = (row as { name?: unknown }).name
    const name = typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim() : id
    out.push({ id, name })
  }
  return out
}

export function emptyPolling(): StoredPolling {
  return { enabled: false, poolProviderID: DEFAULT_POOL_PROVIDER, port: DEFAULT_POOL_PORT, strategy: "round-robin" }
}

export function emptyStore(): SettingsStore {
  return { version: 2, activeServiceId: "", services: [], polling: emptyPolling(), updatedAt: "" }
}

function parsePolling(raw: unknown): StoredPolling {
  const polling = emptyPolling()
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return polling
  const obj = raw as Record<string, unknown>
  polling.enabled = obj.enabled === true
  const poolID = typeof obj.poolProviderID === "string" ? sanitizeProviderID(obj.poolProviderID) : ""
  if (poolID) polling.poolProviderID = poolID
  const port = validPort(obj.port)
  if (port) polling.port = port
  polling.strategy = "round-robin"
  return polling
}

function normalizeService(raw: unknown, index: number): StoredService | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const baseURL = typeof obj.baseURL === "string" ? obj.baseURL.trim() : ""
  if (!baseURL) return null
  const providerID = sanitizeProviderID(typeof obj.providerID === "string" ? obj.providerID : "")
  const models = normalizeModelList(obj.models)
  const modelRaw = typeof obj.model === "string" ? obj.model.trim() : ""
  const model = modelRaw && models.some((m) => m.id === modelRaw) ? modelRaw : models[0]?.id || modelRaw
  const idRaw = typeof obj.id === "string" ? obj.id.trim() : ""
  const nameRaw = typeof obj.name === "string" ? obj.name.trim() : ""
  const now = new Date().toISOString()
  const provider = providerID || `compat-${index + 1}`
  return {
    id: idRaw || `svc-migrated-${index + 1}`,
    name: nameRaw || defaultServiceName(baseURL) || provider,
    providerID: provider,
    baseURL,
    apiKey: typeof obj.apiKey === "string" ? obj.apiKey : "",
    model,
    models,
    enabled: obj.enabled !== false,
    createdAt: typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : now,
  }
}

/**
 * Accepts both the v1 single-service settings file and the v2 multi-service store.
 * Legacy v1 files (`{baseURL, apiKey, providerID, model, models}`) migrate to a single service.
 */
export function parseSettings(raw: unknown): { store: SettingsStore; migrated: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { store: emptyStore(), migrated: false }
  const obj = raw as Record<string, unknown>
  const polling = parsePolling(obj.polling)

  if (Array.isArray(obj.services)) {
    const services: StoredService[] = []
    const seenIDs = new Set<string>()
    const seenProviders = new Set<string>()
    for (const row of obj.services) {
      const service = normalizeService(row, services.length)
      if (!service) continue
      if (seenIDs.has(service.id)) service.id = `${service.id}-${services.length + 1}`
      if (seenProviders.has(service.providerID)) continue
      if (service.providerID === polling.poolProviderID) service.providerID = `${service.providerID}-svc`
      seenIDs.add(service.id)
      seenProviders.add(service.providerID)
      services.push(service)
    }
    let active = typeof obj.activeServiceId === "string" ? obj.activeServiceId : ""
    if (!services.some((s) => s.id === active)) active = services[0]?.id || ""
    return {
      store: {
        version: 2,
        activeServiceId: active,
        services,
        polling,
        updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
      },
      migrated: false,
    }
  }

  const legacyBaseURL = typeof obj.baseURL === "string" ? obj.baseURL.trim() : ""
  if (legacyBaseURL) {
    const legacyModels = normalizeModelList(obj.models)
    let legacyProvider = sanitizeProviderID(typeof obj.providerID === "string" ? obj.providerID : "") || "compat-legacy"
    if (legacyProvider === polling.poolProviderID) legacyProvider = `${legacyProvider}-svc`
    const now = new Date().toISOString()
    const service: StoredService = {
      id: "svc-legacy",
      name: defaultServiceName(legacyBaseURL) || legacyProvider,
      providerID: legacyProvider,
      baseURL: legacyBaseURL,
      apiKey: typeof obj.apiKey === "string" ? obj.apiKey : "",
      model: typeof obj.model === "string" && obj.model ? obj.model : legacyModels[0]?.id || "",
      models: legacyModels,
      enabled: true,
      createdAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : now,
      updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : now,
    }
    return {
      store: {
        version: 2,
        activeServiceId: service.id,
        services: [service],
        polling,
        updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
      },
      migrated: true,
    }
  }

  return { store: { version: 2, activeServiceId: "", services: [], polling, updatedAt: "" }, migrated: false }
}

export function serializeStore(store: SettingsStore): string {
  return `${JSON.stringify({ ...store, version: 2, updatedAt: new Date().toISOString() }, null, 2)}\n`
}

export function poolEligibleServices(store: SettingsStore): StoredService[] {
  return store.services.filter((s) => s.enabled && Array.isArray(s.models) && s.models.length > 0)
}

export function unionServiceModels(store: SettingsStore): StoredModel[] {
  const seen = new Map<string, StoredModel>()
  for (const service of store.services) {
    if (!service.enabled) continue
    for (const model of service.models) {
      if (!model || !model.id || seen.has(model.id)) continue
      seen.set(model.id, { id: model.id, name: model.name || model.id })
    }
  }
  return [...seen.values()]
}
