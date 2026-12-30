const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

function parsePayload(res) {
  if (!res) return null
  let body = res.json
  if (typeof body === "string") {
    try {
      body = JSON.parse(body)
    } catch {
      return null
    }
  }
  if (body && typeof body === "object" && body.output && typeof body.output === "object") return body.output
  return body && typeof body === "object" ? body : null
}

function responseError(res, fallback) {
  const body = parsePayload(res)
  if (body && typeof body.message === "string" && body.message) return body.message
  if (body && body.error) {
    if (typeof body.error === "string") return body.error
    if (typeof body.error.message === "string") return body.error.message
  }
  if (res && res.error) {
    if (typeof res.error === "string") return res.error
    if (typeof res.error.message === "string") return res.error.message
  }
  if (res && typeof res.status === "number") return `${fallback}（HTTP ${res.status}）`
  return fallback
}

function short(text, max) {
  const s = String(text || "")
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function normalizeService(raw) {
  const s = raw && typeof raw === "object" ? raw : {}
  return {
    id: typeof s.id === "string" ? s.id : "",
    name: typeof s.name === "string" ? s.name : "",
    providerID: typeof s.providerID === "string" ? s.providerID : "",
    baseURL: typeof s.baseURL === "string" ? s.baseURL : "",
    apiKey: typeof s.apiKey === "string" ? s.apiKey : "",
    model: typeof s.model === "string" ? s.model : "",
    enabled: s.enabled !== false,
    saved: s.saved === true,
    models: Array.isArray(s.models)
      ? s.models
          .filter((m) => m && typeof m.id === "string")
          .map((m) => ({ id: m.id, name: typeof m.name === "string" && m.name ? m.name : m.id }))
      : [],
  }
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const baseURL = ctx.CreateEditor("")
  const apiKey = ctx.CreateEditor("")
  const providerID = ctx.CreateEditor("")
  const portText = ctx.CreateEditor("17870")
  const poolIDText = ctx.CreateEditor("compat-pool")

  let configPath = ""
  let services = []
  let polling = { enabled: false, poolProviderID: "compat-pool", port: 17870, strategy: "round-robin", poolURL: "" }
  let gateway = { running: false, port: 0, external: false, error: "", routes: [] }

  let editingId = ""
  let formModels = []
  let selectedModel = ""
  let busy = ""
  let status = ""
  let statusOK = null
  let loaded = false

  baseURL.Changed.Connect(() => changed.Fire())
  apiKey.Changed.Connect(() => changed.Fire())
  providerID.Changed.Connect(() => changed.Fire())
  portText.Changed.Connect(() => changed.Fire())
  poolIDText.Changed.Connect(() => changed.Fire())

  function fail(text, toastTitle) {
    status = String(text || "操作失败")
    statusOK = false
    if (toastTitle) Toast.Error(toastTitle, short(status, 120))
    changed.Fire()
  }

  function applyState(state) {
    if (!state || typeof state !== "object") return
    configPath = typeof state.configPath === "string" ? state.configPath : ""
    services = Array.isArray(state.services) ? state.services.map(normalizeService) : []

    const p = state.polling && typeof state.polling === "object" ? state.polling : {}
    polling = {
      enabled: p.enabled === true,
      poolProviderID: typeof p.poolProviderID === "string" && p.poolProviderID ? p.poolProviderID : "compat-pool",
      port: Number.isFinite(p.port) ? p.port : 17870,
      strategy: typeof p.strategy === "string" ? p.strategy : "round-robin",
      poolURL: typeof p.poolURL === "string" ? p.poolURL : "",
    }
    const g = state.gateway && typeof state.gateway === "object" ? state.gateway : {}
    gateway = {
      running: g.running === true,
      port: Number.isFinite(g.port) ? g.port : 0,
      external: g.external === true,
      error: typeof g.error === "string" ? g.error : "",
      routes: Array.isArray(g.routes)
        ? g.routes
            .filter((r) => r && typeof r.providerID === "string")
            .map((r) => ({
              providerID: r.providerID,
              count: Number.isFinite(r.count) ? r.count : 0,
              lastError: typeof r.lastError === "string" ? r.lastError : "",
            }))
        : [],
    }

    if (!portText.Focused()) portText.SetText(String(polling.port))
    if (!poolIDText.Focused()) poolIDText.SetText(polling.poolProviderID)

    if (editingId && !services.some((s) => s.id === editingId)) resetEditor()
  }

  function resetEditor() {
    editingId = ""
    baseURL.SetText("")
    apiKey.SetText("")
    providerID.SetText("")
    formModels = []
    selectedModel = ""
  }

  function loadEditor(service) {
    editingId = service.id
    baseURL.SetText(service.baseURL)
    apiKey.SetText(service.apiKey)
    providerID.SetText(service.providerID)
    formModels = service.models.slice()
    selectedModel = service.models.some((m) => m.id === service.model)
      ? service.model
      : service.models[0]
        ? service.models[0].id
        : ""
  }

  async function loadState(initial) {
    try {
      const res = await Server.RpcAsync("openai-compatible", "getState", {})
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok && data.state) {
        applyState(data.state)
        if (initial && data.message && !status) {
          status = data.message
          statusOK = null
        }
      } else if (!loaded) {
        status = responseError(res, "无法读取插件状态")
        statusOK = false
      }
    } catch (err) {
      if (!loaded) {
        status = `无法读取插件状态：${(err && err.message) || err}`
        statusOK = false
      }
    }
    loaded = true
    changed.Fire()
  }

  async function runAction(action, payload, opts) {
    const options = opts || {}
    busy = options.busy || action
    status = options.pending || "处理中…"
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", action, payload)
      const data = parsePayload(res)
      const state = data && data.state ? data.state : null
      const transportOK = !!(res && res.ok && data)
      const dataOK = transportOK && data.ok === true
      if (state) applyState(state)
      if (dataOK) {
        status = data.message || options.success || "完成"
        statusOK = true
        if (options.success) Toast.Success(options.success, short(status, 120))
      } else {
        status = (data && typeof data.message === "string" && data.message) || responseError(res, options.error || "操作失败")
        statusOK = false
        Toast.Error(options.error || "操作失败", short(status, 120))
      }
      if (options.after) options.after(state, dataOK)
    } catch (err) {
      status = String((err && err.message) || err)
      statusOK = false
      Toast.Error(options.error || "操作失败", short(status, 120))
    } finally {
      busy = ""
      changed.Fire()
    }
  }

  async function discover() {
    if (busy) return
    const url = baseURL.Text().trim()
    if (!url) {
      fail("请先填写 Base URL", "模型识别失败")
      return
    }
    busy = "discover"
    status = "正在请求 GET /models…"
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", "discover", { baseURL: url, apiKey: apiKey.Text().trim() })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        formModels = Array.isArray(data.models) ? data.models.map((m) => ({ id: m.id, name: m.name || m.id })) : []
        if (!formModels.some((m) => m.id === selectedModel)) selectedModel = formModels[0] ? formModels[0].id : ""
        status = `${data.message} · ${data.modelsURL}`
        statusOK = true
        Toast.Success("模型识别成功", data.message)
      } else {
        status = (data && data.message) || responseError(res, "模型识别失败")
        statusOK = false
        Toast.Error("模型识别失败", short(status, 120))
      }
    } catch (err) {
      status = String((err && err.message) || err)
      statusOK = false
      Toast.Error("模型识别失败", short(status, 120))
    } finally {
      busy = ""
      changed.Fire()
    }
  }

  async function testConnection() {
    if (busy) return
    const url = baseURL.Text().trim()
    if (!url) {
      fail("请先填写 Base URL", "测试失败")
      return
    }
    busy = "test"
    status = selectedModel ? `正在测试模型 ${selectedModel}…` : "正在识别模型并测试…"
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", "test", {
        baseURL: url,
        apiKey: apiKey.Text().trim(),
        model: selectedModel || undefined,
      })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        if (data.model) {
          selectedModel = data.model
          if (!formModels.some((m) => m.id === data.model)) formModels = formModels.concat([{ id: data.model, name: data.model }])
        }
        status = data.message || "测试通过"
        statusOK = true
        Toast.Success("测试通过", short(data.message, 120))
      } else {
        status = (data && data.message) || responseError(res, "测试失败")
        statusOK = false
        Toast.Error("测试失败", short(status, 120))
      }
    } catch (err) {
      status = String((err && err.message) || err)
      statusOK = false
      Toast.Error("测试失败", short(status, 120))
    } finally {
      busy = ""
      changed.Fire()
    }
  }

  async function saveService() {
    if (busy) return
    const form = {
      id: editingId || undefined,
      baseURL: baseURL.Text().trim(),
      apiKey: apiKey.Text().trim(),
      providerID: providerID.Text().trim(),
      model: selectedModel || undefined,
    }
    if (!form.baseURL) {
      fail("请先填写 Base URL", "保存失败")
      return
    }
    const wasEditing = !!editingId
    await runAction("saveService", form, {
      busy: "save",
      pending: "正在识别模型并写入 OpenCode 配置…",
      success: wasEditing ? "已更新服务" : "已保存服务",
      error: "保存失败",
      after: (state, ok) => {
        if (!ok || !state) return
        const savedID = state.activeServiceId || editingId
        const svc = services.find((s) => s.id === savedID)
        if (svc) {
          editingId = svc.id
          baseURL.SetText(svc.baseURL)
          apiKey.SetText(svc.apiKey)
          providerID.SetText(svc.providerID)
          formModels = svc.models.slice()
          selectedModel = svc.models.some((m) => m.id === svc.model)
            ? svc.model
            : svc.models[0]
              ? svc.models[0].id
              : ""
        }
      },
    })
  }

  async function removeService(service) {
    if (busy) return
    if (editingId === service.id) resetEditor()
    await runAction(
      "removeService",
      { id: service.id },
      {
        busy: "remove",
        pending: `正在移除服务 ${service.providerID}…`,
        success: "已移除服务",
        error: "移除失败",
      },
    )
  }

  async function toggleService(service, enabled) {
    if (busy) return
    if (service.enabled === enabled) return
    await runAction(
      "setEnabled",
      { id: service.id, enabled: !!enabled },
      {
        busy: enabled ? "enable" : "disable",
        pending: enabled ? `正在启用服务 ${service.providerID}…` : `正在停用服务 ${service.providerID}…`,
        success: enabled ? "已启用服务" : "已停用服务",
        error: enabled ? "启用失败" : "停用失败",
      },
    )
  }

  async function togglePolling(enabled) {
    if (busy) return
    if (polling.enabled === enabled) return
    await runAction(
      "setPolling",
      { enabled: !!enabled },
      {
        busy: "polling",
        pending: enabled ? "正在启动本地轮询网关…" : "正在关闭轮询网关…",
        success: enabled ? "轮询已开启" : "轮询已关闭",
        error: enabled ? "开启轮询失败" : "关闭轮询失败",
      },
    )
  }

  async function applyPolling() {
    if (busy) return
    const rawPort = portText.Text().trim()
    const port = Number(rawPort)
    if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1024 || port > 65535) {
      fail("监听端口必须是 1024-65535 之间的整数", "轮询设置无效")
      return
    }
    const poolID = poolIDText.Text().trim()
    if (poolID && !/^[a-zA-Z0-9._-]+$/.test(poolID)) {
      fail("池提供商 ID 只能包含字母、数字、点、下划线和连字符", "轮询设置无效")
      return
    }
    await runAction(
      "setPolling",
      { enabled: polling.enabled, port: rawPort, poolProviderID: poolID || undefined },
      {
        busy: "polling",
        pending: "正在应用轮询设置…",
        success: "轮询设置已应用",
        error: "应用轮询设置失败",
      },
    )
  }

  function startNewService() {
    if (busy) return
    resetEditor()
    status = "已切换到“添加新服务”：填写 Base URL 与 API Key 后识别模型并保存。"
    statusOK = null
    changed.Fire()
  }

  function editService(service) {
    if (busy) return
    loadEditor(service)
    status = `正在编辑服务 ${service.providerID}；修改后点击“保存服务”。`
    statusOK = null
    changed.Fire()
  }

  ctx.AddSetting({
    id: "openai-compatible-provider",
    title: "OpenAI 兼容服务（多服务 + 轮询）",
    description:
      "管理多个 OpenAI 兼容服务（Base URL / API Key / 模型），可同时启用；开启轮询后所有已启用服务通过本地网关按请求轮流分发，并写入一个轮询池提供商。",
    keywords:
      "openai compatible provider base url api key model 模型 识别 测试 兼容 提供商 设置 多服务 轮询 负载均衡 round robin pool",
    render: (view) => {
      const version = [
        changed.Version(),
        baseURL.Version(),
        apiKey.Version(),
        providerID.Version(),
        portText.Version(),
        poolIDText.Version(),
        busy,
        statusOK === null ? 0 : statusOK ? 1 : 2,
        editingId,
        selectedModel,
        formModels.length,
        services.map((s) => `${s.id}:${s.providerID}:${s.enabled ? 1 : 0}:${s.saved ? 1 : 0}:${s.models.length}`).join(","),
        polling.enabled ? 1 : 0,
        polling.poolURL,
        gateway.running ? 1 : 0,
        gateway.port,
        gateway.external ? 1 : 0,
        gateway.error,
        gateway.routes.map((r) => `${r.providerID}:${r.count}:${r.lastError}`).join("|"),
      ].join(";")

      return view.Memo("openai-compatible-row", version, () => {
        const disabled = !!busy
        const rows = []

        // ---- Polling section ----
        rows.push(
          ui.text("轮询（多服务轮流使用）", { size: 13, weight: "semibold", color: "text-strong", w: 460 }),
        )
        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text("开启轮询", { size: 12, color: "text-weak", w: 72 }),
            ui.switch({
              key: "polling-enabled",
              checked: polling.enabled,
              disabled,
              onChange: view.Handler((event) => togglePolling(!!(event && event.checked))),
            }),
            ui.text(
              polling.enabled
                ? "每个请求按顺序轮流分发给已启用的服务（按模型匹配；429 / 5xx / 网络错误自动切换下一个）"
                : "关闭时各服务作为独立提供商使用，互不轮换",
              { size: 12, color: "text-weak", wrap: true, w: 360 },
            ),
          ]),
        )
        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text("监听端口", { size: 12, color: "text-weak", w: 72 }),
            ui.field({
              key: "pool-port",
              editor: portText,
              placeholder: "17870",
              size: "small",
              w: 90,
              mono: true,
              disabled,
              clearable: portText.Text().length > 0 && !disabled,
              onSubmit: view.Handler(() => applyPolling()),
            }),
            ui.text("池提供商 ID", { size: 12, color: "text-weak" }),
            ui.field({
              key: "pool-id",
              editor: poolIDText,
              placeholder: "compat-pool",
              size: "small",
              w: 150,
              mono: true,
              disabled,
              clearable: poolIDText.Text().length > 0 && !disabled,
              onSubmit: view.Handler(() => applyPolling()),
            }),
            ui.button({
              key: "apply-polling",
              text: busy === "polling" ? "应用中…" : "应用",
              size: "small",
              variant: "outline",
              loading: busy === "polling",
              disabled,
              onPress: view.Handler(() => applyPolling()),
            }),
            ui.button({
              key: "refresh",
              text: "刷新",
              size: "small",
              variant: "outline",
              disabled,
              onPress: view.Handler(() => loadState(false)),
            }),
          ]),
        )

        if (polling.enabled) {
          if (gateway.running) {
            const total = gateway.routes.reduce((sum, r) => sum + (Number(r.count) || 0), 0)
            rows.push(
              ui.text(
                `轮询池运行中：${polling.poolURL || `http://127.0.0.1:${gateway.port}/v1`} · 池提供商 ${polling.poolProviderID}${gateway.external ? "（复用已在运行的网关）" : ""} · 已转发 ${total} 次`,
                { size: 12, color: "status-success", w: 460, wrap: true },
              ),
            )
            if (gateway.routes.length > 0) {
              const detail = gateway.routes
                .map(
                  (r) =>
                    `${r.providerID}×${r.count}${r.lastError ? `（最近错误：${short(r.lastError, 60)}）` : ""}`,
                )
                .join(" · ")
              rows.push(ui.text(`分发明细：${detail}`, { size: 12, color: "text-weak", w: 460, wrap: true }))
            }
          } else {
            rows.push(
              ui.text(`轮询已开启但网关未运行${gateway.error ? `：${gateway.error}` : ""}`, {
                size: 12,
                color: "status-danger",
                w: 460,
                wrap: true,
              }),
            )
          }
        }

        rows.push(ui.divider({ key: "div-services" }))

        // ---- Service list ----
        const enabledCount = services.filter((s) => s.enabled).length
        rows.push(
          ui.text(`服务列表（共 ${services.length} 个，启用 ${enabledCount} 个）`, {
            size: 13,
            weight: "semibold",
            color: "text-strong",
            w: 460,
          }),
        )
        if (services.length === 0) {
          rows.push(
            ui.text("尚未保存任何服务：在下方填写 Base URL 与 API Key，点击“识别模型”后“保存服务”。", {
              size: 12,
              color: "text-weak",
              w: 460,
              wrap: true,
            }),
          )
        } else {
          for (const svc of services) {
            const title = svc.name && svc.name !== svc.providerID ? `${svc.name} · ${svc.providerID}` : svc.providerID
            const stateLabel = !svc.enabled ? "已停用" : svc.saved ? "已写入配置" : "未写入配置"
            const meta = `${svc.baseURL} · ${svc.models.length} 个模型 · ${stateLabel}`
            rows.push(
              ui.col({ gap: 2, key: `svc-${svc.id}` }, [
                ui.row({ gap: 8, align: "center", wrap: true }, [
                  ui.switch({
                    key: `svc-switch-${svc.id}`,
                    checked: svc.enabled,
                    disabled,
                    onChange: view.Handler((event) => toggleService(svc, !!(event && event.checked))),
                  }),
                  ui.text(title, { size: 13, mono: true, color: "text-strong", w: 170, truncate: true }),
                  ui.text(meta, {
                    size: 12,
                    color: !svc.enabled ? "text-weaker" : svc.saved ? "text-weak" : "status-warning",
                    w: 250,
                    truncate: true,
                  }),
                  ui.button({
                    key: `svc-edit-${svc.id}`,
                    text: "编辑",
                    size: "small",
                    variant: "outline",
                    disabled,
                    onPress: view.Handler(() => editService(svc)),
                  }),
                  ui.button({
                    key: `svc-del-${svc.id}`,
                    text: "删除",
                    size: "small",
                    variant: "danger",
                    disabled,
                    onPress: view.Handler(() => removeService(svc)),
                  }),
                ]),
              ]),
            )
          }
        }

        rows.push(ui.divider({ key: "div-editor" }))

        // ---- Editor ----
        const editing = editingId ? services.find((s) => s.id === editingId) : null
        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text(editing ? `编辑服务：${editing.providerID}` : "添加新服务", {
              size: 13,
              weight: "semibold",
              color: "text-strong",
            }),
            editing
              ? ui.button({
                  key: "new-service",
                  text: "改为新建服务",
                  size: "small",
                  variant: "outline",
                  disabled,
                  onPress: view.Handler(() => startNewService()),
                })
              : null,
          ]),
        )

        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text("Base URL", { size: 12, color: "text-weak", w: 72 }),
            ui.field({
              key: "baseurl",
              editor: baseURL,
              placeholder: "http://192.168.152.1:23333/v1",
              size: "small",
              w: 330,
              mono: true,
              disabled,
              clearable: baseURL.Text().length > 0 && !disabled,
              onSubmit: view.Handler(() => discover()),
            }),
          ]),
        )

        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text("API Key", { size: 12, color: "text-weak", w: 72 }),
            ui.field({
              key: "apikey",
              editor: apiKey,
              placeholder: "sk-…（服务端不需要可留空）",
              size: "small",
              w: 330,
              secure: true,
              disabled,
              clearable: apiKey.Text().length > 0 && !disabled,
            }),
          ]),
        )

        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.text("提供商 ID", { size: 12, color: "text-weak", w: 72 }),
            ui.field({
              key: "providerid",
              editor: providerID,
              placeholder: "留空则按 host:port 自动生成",
              size: "small",
              w: 250,
              mono: true,
              disabled,
              clearable: providerID.Text().length > 0 && !disabled,
              onSubmit: view.Handler(() => saveService()),
            }),
          ]),
        )

        rows.push(
          ui.row({ gap: 8, align: "center", wrap: true }, [
            ui.button({
              key: "discover",
              text: busy === "discover" ? "识别中…" : "识别模型",
              size: "small",
              variant: "outline",
              loading: busy === "discover",
              disabled,
              onPress: view.Handler(() => discover()),
            }),
            ui.button({
              key: "test",
              text: busy === "test" ? "测试中…" : "测试",
              size: "small",
              variant: "primary",
              loading: busy === "test",
              disabled,
              onPress: view.Handler(() => testConnection()),
            }),
            ui.button({
              key: "save",
              text: busy === "save" ? "保存中…" : editing ? "保存服务" : "添加并保存",
              size: "small",
              variant: "primary",
              loading: busy === "save",
              disabled,
              onPress: view.Handler(() => saveService()),
            }),
          ]),
        )

        if (formModels.length > 0) {
          const options = formModels.map((m) => ({
            value: m.id,
            label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
          }))
          rows.push(
            ui.row({ gap: 8, align: "center", wrap: true }, [
              ui.text("测试模型", { size: 12, color: "text-weak", w: 72 }),
              ui.select({
                key: "model",
                value: selectedModel || undefined,
                placeholder: "选择用于测试的模型",
                w: 330,
                options,
                disabled,
                onChange: view.Handler((event) => {
                  const value = event && event.value ? String(event.value) : ""
                  if (value) {
                    selectedModel = value
                    changed.Fire()
                  }
                }),
              }),
            ]),
          )
        } else {
          rows.push(
            ui.text("尚未识别模型：填写 Base URL 与 API Key 后点击“识别模型”。", {
              size: 12,
              color: "text-weak",
              w: 420,
            }),
          )
        }

        const statusColor = statusOK === false ? "status-danger" : statusOK === true ? "status-success" : "text-weak"
        const statusText =
          status ||
          "多个服务可同时保存并启用；开启轮询后请把模型请求指向轮询池提供商（默认 compat-pool）。修改配置后重启 OpenCode 或执行 opencode reload 生效。"
        rows.push(ui.text(statusText, { size: 12, color: statusColor, w: 460, wrap: true }))
        if (configPath) {
          rows.push(ui.text(`配置文件：${configPath}`, { size: 11, color: "text-weaker", w: 460, wrap: true, mono: true }))
        }

        return ui.col({ gap: 8 }, rows.flat().filter(Boolean))
      })
    },
  })

  loadState(true)
})
