// @ts-nocheck
/**
 * Local round-robin gateway for OpenAI-compatible services.
 *
 * OpenCode's provider layer sends its requests to this loopback server; the gateway
 * transparently forwards each request to the next eligible upstream service (round-robin),
 * failing over to the remaining services when an upstream is unreachable or answers with
 * a retryable status before the response body is relayed.
 */
import { createServer } from "node:http"
import { once } from "node:events"

export type GatewayModel = { id: string; name?: string }

export type GatewayService = {
  id?: string
  providerID: string
  baseURL: string
  apiKey?: string
  models: GatewayModel[]
  enabled?: boolean
}

export type PoolGatewayOptions = {
  getServices: () => GatewayService[]
  getPoolID?: () => string
  log?: (line: string) => void
  timeoutMs?: number
  maxBodyBytes?: number
}

export type GatewayStartResult = { port: number; external: boolean }
export type GatewayStatus = { running: boolean; port: number; external: boolean; error: string }
export type GatewayRouteStat = { providerID: string; count: number; lastError: string }

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524])
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])
const HEALTH_PATH = "/__openai-compatible-pool/health"

function joinURL(baseURL: string, incomingURL: string): string {
  const base = String(baseURL || "").replace(/\/+$/, "")
  const raw = String(incomingURL || "/")
  const q = raw.indexOf("?")
  const path = q >= 0 ? raw.slice(0, q) : raw
  const query = q >= 0 ? raw.slice(q) : ""
  let suffix = path
  if (suffix === "/v1") suffix = ""
  else if (suffix.startsWith("/v1/")) suffix = suffix.slice(3)
  if (suffix && !suffix.startsWith("/")) suffix = `/${suffix}`
  return `${base}${suffix === "/" ? "" : suffix}${query}`
}

function cleanIncomingHeaders(raw: Record<string, unknown>, service: GatewayService): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw || {})) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower === "host" || lower === "authorization" || lower === "content-length" || lower === "accept-encoding") continue
    if (HOP_BY_HOP.has(lower)) continue
    out[lower] = Array.isArray(value) ? value.join(", ") : String(value)
  }
  const apiKey = typeof service.apiKey === "string" ? service.apiKey.trim() : ""
  if (apiKey) out["authorization"] = `Bearer ${apiKey}`
  out["accept-encoding"] = "identity"
  return out
}

function cleanResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (HOP_BY_HOP.has(lower) || lower === "content-encoding" || lower === "content-length") return
    out[lower] = value
  })
  return out
}

async function readBody(req, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new Error(`请求体超过 ${maxBytes} 字节上限`)
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function sendJSON(res, status: number, payload: unknown): void {
  if (res.headersSent) {
    try {
      res.end()
    } catch {
      // The socket is already gone.
    }
    return
  }
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  })
  res.end(text)
}

function sendPoolError(res, status: number, message: string, detail?: string): void {
  sendJSON(res, status, {
    error: {
      message: detail ? `${message}：${detail}` : message,
      type: "openai_compatible_pool_error",
      code: "pool_error",
    },
  })
}

async function probeExistingPool(port: number): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 800)
  try {
    const response = await fetch(`http://127.0.0.1:${port}${HEALTH_PATH}`, { signal: controller.signal })
    if (!response.ok) return false
    const data = await response.json().catch(() => null)
    return !!(data && data.ok && data.plugin === "openai-compatible")
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export function createPoolGateway(options: PoolGatewayOptions) {
  const log = (line: string) => {
    try {
      options.log?.(line)
    } catch {
      // Logging must never break request handling.
    }
  }
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 180000
  const maxBodyBytes =
    typeof options.maxBodyBytes === "number" && options.maxBodyBytes > 0
      ? Math.trunc(options.maxBodyBytes)
      : 64 * 1024 * 1024

  const counters = new Map<string, number>()
  const stats = new Map<string, { count: number; lastError: string }>()
  let server = null
  let listeningPort = 0
  let external = false
  let lastError = ""
  let startQueue = Promise.resolve()

  function routeStat(providerID: string): { count: number; lastError: string } {
    let entry = stats.get(providerID)
    if (!entry) {
      entry = { count: 0, lastError: "" }
      stats.set(providerID, entry)
    }
    return entry
  }

  function recordSuccess(service: GatewayService): void {
    const entry = routeStat(service.providerID || "unknown")
    entry.count += 1
  }

  function recordFailure(service: GatewayService, detail: string): void {
    const entry = routeStat(service.providerID || "unknown")
    entry.lastError = detail.slice(0, 240)
  }

  function enabledServices(): GatewayService[] {
    let list: GatewayService[] = []
    try {
      list = Array.isArray(options.getServices()) ? options.getServices() : []
    } catch (err) {
      log(`getServices failed: ${err instanceof Error ? err.message : String(err)}`)
      list = []
    }
    return list.filter(
      (service) =>
        service &&
        service.enabled !== false &&
        typeof service.baseURL === "string" &&
        service.baseURL.trim().length > 0,
    )
  }

  function orderedCandidates(services: GatewayService[], model: string): GatewayService[] {
    // Only services that actually advertise the requested model take part in the rotation;
    // an empty model list on a service means "models not discovered yet" and matches anything.
    const eligible = model
      ? services.filter(
          (s) =>
            !Array.isArray(s.models) ||
            s.models.length === 0 ||
            s.models.some((m) => m && m.id === model),
        )
      : services.slice()
    if (eligible.length === 0) return []
    const key = model || "*"
    const rawStart = counters.get(key) ?? 0
    const start = rawStart % eligible.length
    counters.set(key, (rawStart + 1) % 1_000_000_007)
    return eligible.slice(start).concat(eligible.slice(0, start))
  }

  async function handleModels(res): Promise<void> {
    const seen = new Map()
    for (const service of enabledServices()) {
      for (const model of Array.isArray(service.models) ? service.models : []) {
        if (!model || !model.id || seen.has(model.id)) continue
        seen.set(model.id, { id: model.id, object: "model", created: 0, owned_by: service.providerID || "pool" })
      }
    }
    sendJSON(res, 200, { object: "list", data: [...seen.values()] })
  }

  async function handle(req, res): Promise<void> {
    const url = req.url || "/"
    const pathOnly = url.split("?")[0]

    if (pathOnly === HEALTH_PATH) {
      let pool = ""
      try {
        pool = options.getPoolID?.() || ""
      } catch {
        pool = ""
      }
      sendJSON(res, 200, { ok: true, plugin: "openai-compatible", pool })
      return
    }

    const services = enabledServices()
    if (!services.length) {
      sendPoolError(res, 502, "轮询池没有已启用的 OpenAI 兼容服务")
      return
    }

    if ((pathOnly === "/v1/models" || pathOnly === "/models" || pathOnly === "/models/") && req.method === "GET") {
      await handleModels(res)
      return
    }

    const body = ["GET", "HEAD"].includes(req.method || "GET") ? Buffer.alloc(0) : await readBody(req, maxBodyBytes)
    let payload = null
    if (body.length > 0) {
      try {
        payload = JSON.parse(body.toString("utf8"))
      } catch {
        payload = null
      }
    }
    const model = payload && typeof payload.model === "string" ? payload.model.trim() : ""
    const candidates = orderedCandidates(services, model)
    if (!candidates.length) {
      sendPoolError(res, 404, model ? `没有服务提供模型 ${model}` : "轮询池没有可用服务")
      return
    }

    let lastFailure = { status: 502, detail: "" }
    for (let index = 0; index < candidates.length; index += 1) {
      const service = candidates[index]
      const target = joinURL(service.baseURL, url)
      const headers = cleanIncomingHeaders(req.headers, service)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs} ms`)), timeoutMs)
      const startedAt = Date.now()
      let response
      try {
        response = await fetch(target, {
          method: req.method || "GET",
          headers,
          body: body.length > 0 ? body : undefined,
          signal: controller.signal,
          redirect: "manual",
        })
      } catch (err) {
        clearTimeout(timer)
        const detail = err instanceof Error ? err.message : String(err)
        recordFailure(service, detail)
        log(`route ${req.method} ${pathOnly} model=${model || "-"} -> ${service.providerID} failed: ${detail}`)
        lastFailure = { status: 502, detail }
        continue
      }
      clearTimeout(timer)

      if (RETRYABLE_STATUS.has(response.status) && index < candidates.length - 1) {
        let detail = ""
        try {
          detail = (await response.text()).slice(0, 240)
        } catch {
          detail = ""
        }
        recordFailure(service, `HTTP ${response.status}${detail ? ` ${detail}` : ""}`)
        log(`route ${req.method} ${pathOnly} model=${model || "-"} -> ${service.providerID} HTTP ${response.status}, trying next`)
        lastFailure = { status: response.status, detail }
        continue
      }

      const responseHeaders = cleanResponseHeaders(response.headers)
      if (!responseHeaders["content-type"]) responseHeaders["content-type"] = "application/json"
      res.writeHead(response.status, responseHeaders)
      if (req.socket && typeof req.socket.setNoDelay === "function") req.socket.setNoDelay(true)
      if (res.flushHeaders) res.flushHeaders()

      if (req.method === "HEAD" || !response.body) {
        res.end()
        recordSuccess(service)
        log(`route ${req.method} ${pathOnly} model=${model || "-"} -> ${service.providerID} HTTP ${response.status} ${Date.now() - startedAt}ms`)
        return
      }

      const onClose = () => {
        if (!res.writableEnded) controller.abort(new Error("client closed"))
      }
      res.on("close", onClose)
      try {
        for await (const chunk of response.body) {
          if (res.destroyed) break
          if (!res.write(chunk)) await once(res, "drain")
        }
        if (!res.writableEnded) res.end()
        recordSuccess(service)
        log(`route ${req.method} ${pathOnly} model=${model || "-"} -> ${service.providerID} HTTP ${response.status} ${Date.now() - startedAt}ms`)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        recordFailure(service, `stream: ${detail}`)
        log(`route ${req.method} ${pathOnly} model=${model || "-"} -> ${service.providerID} stream failed: ${detail}`)
        if (!res.destroyed) res.destroy()
      } finally {
        res.off("close", onClose)
      }
      return
    }

    const last = lastFailure
    if (last.detail) {
      sendPoolError(res, last.status >= 400 && last.status < 600 ? last.status : 502, "所有上游服务均不可用", last.detail)
    } else {
      sendPoolError(res, 502, "所有上游服务均不可用")
    }
  }

  function attachServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const nextServer = createServer((req, res) => {
        handle(req, res).catch((err) => {
          const detail = err instanceof Error ? err.message : String(err)
          log(`gateway handler error: ${detail}`)
          if (!res.headersSent) sendPoolError(res, 500, "轮询网关内部错误", detail)
          else if (!res.destroyed) res.destroy()
        })
      })
      const onError = (err) => {
        nextServer.removeListener("listening", onListening)
        reject(err)
      }
      const onListening = () => {
        nextServer.removeListener("error", onError)
        server = nextServer
        resolve()
      }
      nextServer.once("error", onError)
      nextServer.once("listening", onListening)
      nextServer.listen(listeningPort, "127.0.0.1")
    })
  }

  async function closeCurrentServer(): Promise<void> {
    if (!server) return
    const current = server
    server = null
    try {
      if (typeof current.closeAllConnections === "function") current.closeAllConnections()
      await new Promise((resolve) => current.close(() => resolve(undefined)))
    } catch {
      // Already closed.
    }
  }

  async function start(preferredPort: number): Promise<GatewayStartResult> {
    const basePort = Number.isInteger(preferredPort) && preferredPort >= 1024 && preferredPort <= 65535 ? preferredPort : 17870
    const task = async (): Promise<GatewayStartResult> => {
      if (server && server.listening && listeningPort === basePort) return { port: listeningPort, external: false }
      if (external && listeningPort === basePort) return { port: listeningPort, external: true }
      await closeCurrentServer()
      external = false
      lastError = ""
      for (let offset = 0; offset < 20; offset += 1) {
        const candidate = basePort + offset
        if (candidate > 65535) break
        listeningPort = candidate
        try {
          await attachServer()
          external = false
          lastError = ""
          log(`listening on 127.0.0.1:${candidate}`)
          return { port: candidate, external: false }
        } catch (err) {
          const code = err && err.code
          server = null
          if (code === "EADDRINUSE") {
            if (await probeExistingPool(candidate)) {
              external = true
              listeningPort = candidate
              lastError = ""
              log(`reusing existing gateway on 127.0.0.1:${candidate}`)
              return { port: candidate, external: true }
            }
            continue
          }
          lastError = err instanceof Error ? err.message : String(err)
          throw err
        }
      }
      listeningPort = 0
      lastError = `端口 ${basePort}-${basePort + 19} 均被占用`
      throw new Error(lastError)
    }
    startQueue = startQueue.then(task, task)
    return startQueue
  }

  async function stop(): Promise<void> {
    const task = async () => {
      await closeCurrentServer()
      external = false
      listeningPort = 0
    }
    startQueue = startQueue.then(task, task)
    await startQueue
  }

  function status(): GatewayStatus {
    const running = !!(server && server.listening) || external
    return { running, port: listeningPort, external, error: lastError }
  }

  function routeStats(): GatewayRouteStat[] {
    return [...stats.entries()].map(([providerID, entry]) => ({
      providerID,
      count: entry.count,
      lastError: entry.lastError,
    }))
  }

  return { start, stop, status, stats: routeStats, joinURL }
}
