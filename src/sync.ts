import {
  buildProviderEntry,
  deriveProviderName,
  existingProviders,
  providerEntryEquals,
  removeProvider,
  upsertProvider,
} from "./core.ts"
import type { ExistingProvider, ProviderEntry } from "./core.ts"
import { POOL_API_KEY, unionServiceModels } from "./store.ts"
import type { SettingsStore, StoredModel, StoredService } from "./store.ts"

function trimSlash(url: string): string {
  return String(url || "").replace(/\/+$/, "")
}

function sameEndpoint(existing: ExistingProvider | undefined, baseURL: string): boolean {
  return !!existing && typeof existing.settings?.baseURL === "string" && trimSlash(existing.settings.baseURL) === trimSlash(baseURL)
}

export function serviceProviderEntry(service: StoredService, existing?: ExistingProvider): ProviderEntry {
  const same = sameEndpoint(existing, service.baseURL)
  const previous = same ? existing : undefined
  const models = service.models.map((m) => ({ id: m.id, name: m.name }))
  const name =
    previous && typeof previous.name === "string" && previous.name.trim()
      ? previous.name
      : service.name || deriveProviderName(service.baseURL)
  const entry = buildProviderEntry({
    name,
    baseURL: service.baseURL,
    apiKey: service.apiKey,
    existing: previous,
    models,
  })
  // Clearing the API key in the UI must actually remove it from the provider entry.
  if (!service.apiKey.trim()) delete entry.settings.apiKey
  return entry
}

export function poolProviderEntry(
  poolID: string,
  poolURL: string,
  models: StoredModel[],
  existing?: ExistingProvider,
): ProviderEntry {
  const loopback = typeof existing?.settings?.baseURL === "string" && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(existing.settings.baseURL)
  const previous = loopback ? existing : undefined
  const name =
    previous && typeof previous.name === "string" && previous.name.trim() ? previous.name : `OpenAI 兼容轮询池 (${poolID})`
  return buildProviderEntry({
    name,
    baseURL: poolURL,
    apiKey: POOL_API_KEY,
    existing: previous,
    models: models.map((m) => ({ id: m.id, name: m.name })),
  })
}

export type SyncResult = {
  text: string
  changed: boolean
  upserted: string[]
  removed: string[]
}

/**
 * Reconciles opencode.json `providers` with the store:
 * - enabled services become openai-compatible providers,
 * - disabled or deleted services (listed in `staleIDs`) are removed,
 * - when polling is on and `poolURL` is reachable, a loopback pool provider is written.
 * Entries already equal to the desired value are left untouched so the config watcher is not woken up.
 */
export function reconcileConfigText(
  text: string,
  next: SettingsStore,
  poolURL: string,
  staleIDs: string[],
): SyncResult {
  const providers = existingProviders(text)
  const desired = new Map<string, ProviderEntry>()

  for (const service of next.services) {
    if (!service.enabled || service.models.length === 0) continue
    desired.set(service.providerID, serviceProviderEntry(service, providers[service.providerID]))
  }

  const union = unionServiceModels(next)
  if (next.polling.enabled && poolURL && union.length > 0) {
    const poolID = next.polling.poolProviderID
    if (!desired.has(poolID)) {
      desired.set(poolID, poolProviderEntry(poolID, poolURL, union, providers[poolID]))
    }
  }

  const toRemove = new Set<string>()
  for (const id of staleIDs) if (id) toRemove.add(id)
  if (next.polling.poolProviderID) toRemove.add(next.polling.poolProviderID)
  for (const id of desired.keys()) toRemove.delete(id)

  let out = text
  let changed = false
  const removed: string[] = []
  const upserted: string[] = []

  for (const id of toRemove) {
    const result = removeProvider(out, id)
    if (result.removed) {
      out = result.text
      changed = true
      removed.push(id)
    }
  }

  for (const [id, entry] of desired) {
    const current = providers[id]
    if (current && providerEntryEquals(current, entry)) continue
    out = upsertProvider(out, id, entry)
    changed = true
    upserted.push(id)
  }

  return { text: out, changed, upserted, removed }
}
