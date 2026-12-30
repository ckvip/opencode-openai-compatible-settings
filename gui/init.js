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

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const baseURL = ctx.CreateEditor("")
  const apiKey = ctx.CreateEditor("")
  const providerID = ctx.CreateEditor("")

  let models = []
  let selectedModel = ""
  let busy = ""
  let status = ""
  let statusOK = null
  let loaded = false

  baseURL.Changed.Connect(() => changed.Fire())
  apiKey.Changed.Connect(() => changed.Fire())
  providerID.Changed.Connect(() => changed.Fire())

  function readForm() {
    return {
      baseURL: baseURL.Text().trim(),
      apiKey: apiKey.Text().trim(),
      providerID: providerID.Text().trim(),
      model: selectedModel,
    }
  }

  function fail(text, toastTitle) {
    status = String(text || "操作失败")
    statusOK = false
    if (toastTitle) Toast.Error(toastTitle, short(status, 120))
    changed.Fire()
  }

  async function loadState() {
    try {
      const res = await Server.RpcAsync("openai-compatible", "getState", {})
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        if (data.baseURL && !baseURL.Focused()) baseURL.SetText(data.baseURL)
        if (data.apiKey && !apiKey.Focused()) apiKey.SetText(data.apiKey)
        if (data.providerID && !providerID.Focused()) providerID.SetText(data.providerID)
        models = Array.isArray(data.models) ? data.models.slice() : []
        selectedModel = (data.model && models.some((m) => m.id === data.model) && data.model) || (models[0] ? models[0].id : data.model || "")
        if (data.message) {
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

  async function discover() {
    if (busy) return
    const form = readForm()
    if (!form.baseURL) {
      fail("请先填写 Base URL", "模型识别失败")
      return
    }
    busy = "discover"
    status = "正在请求 GET /models…"
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", "discover", { baseURL: form.baseURL, apiKey: form.apiKey })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        models = Array.isArray(data.models) ? data.models.slice() : []
        if (!models.some((m) => m.id === selectedModel)) selectedModel = models[0] ? models[0].id : ""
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
    const form = readForm()
    if (!form.baseURL) {
      fail("请先填写 Base URL", "测试失败")
      return
    }
    busy = "test"
    status = form.model ? `正在测试模型 ${form.model}…` : "正在识别模型并测试…"
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", "test", {
        baseURL: form.baseURL,
        apiKey: form.apiKey,
        model: form.model || undefined,
      })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        if (data.model) selectedModel = data.model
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

  async function save() {
    if (busy) return
    const form = readForm()
    if (!form.baseURL) {
      fail("请先填写 Base URL", "保存失败")
      return
    }
    busy = "save"
    status = "正在识别模型并写入 OpenCode 配置…"
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", "save", {
        baseURL: form.baseURL,
        apiKey: form.apiKey,
        providerID: form.providerID,
        model: form.model,
      })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        models = Array.isArray(data.models) ? data.models.slice() : models
        if (!models.some((m) => m.id === selectedModel)) selectedModel = models[0] ? models[0].id : ""
        if (data.providerID && !providerID.Focused()) providerID.SetText(data.providerID)
        status = data.message || "已保存"
        statusOK = true
        Toast.Success("已保存 OpenAI 兼容提供商", short(data.message, 120))
      } else {
        status = (data && data.message) || responseError(res, "保存失败")
        statusOK = false
        Toast.Error("保存失败", short(status, 120))
      }
    } catch (err) {
      status = String((err && err.message) || err)
      statusOK = false
      Toast.Error("保存失败", short(status, 120))
    } finally {
      busy = ""
      changed.Fire()
    }
  }

  async function remove() {
    if (busy) return
    const form = readForm()
    if (!form.providerID) {
      fail("请先填写要移除的提供商 ID", "移除失败")
      return
    }
    busy = "remove"
    status = `正在移除提供商 ${form.providerID}…`
    statusOK = null
    changed.Fire()
    try {
      const res = await Server.RpcAsync("openai-compatible", "remove", { providerID: form.providerID })
      const data = parsePayload(res)
      if (res && res.ok && data && data.ok) {
        models = []
        selectedModel = ""
        status = data.message || "已移除"
        statusOK = true
        Toast.Success("已移除提供商", short(data.message, 120))
      } else {
        status = (data && data.message) || responseError(res, "移除失败")
        statusOK = false
        Toast.Error("移除失败", short(status, 120))
      }
    } catch (err) {
      status = String((err && err.message) || err)
      statusOK = false
      Toast.Error("移除失败", short(status, 120))
    } finally {
      busy = ""
      changed.Fire()
    }
  }

  ctx.AddSetting({
    id: "openai-compatible-provider",
    title: "OpenAI 兼容服务",
    description: "填写 OpenAI 兼容服务的 Base URL 与 API Key，自动识别 /models 中的可用模型并测试对话，保存后写入全局 OpenCode 配置。",
    keywords: "openai compatible provider base url api key model 模型 识别 测试 兼容 提供商 设置",
    render: (view) => {
      const version = `${changed.Version()}:${baseURL.Version()}:${apiKey.Version()}:${providerID.Version()}:${busy}:${statusOK === null ? 0 : statusOK ? 1 : 2}:${models.length}:${selectedModel}`
      return view.Memo("openai-compatible-row", version, () => {
        const disabled = !!busy
        const rows = []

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
              onSubmit: view.Handler(() => save()),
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
              text: busy === "save" ? "保存中…" : "保存",
              size: "small",
              variant: "primary",
              loading: busy === "save",
              disabled,
              onPress: view.Handler(() => save()),
            }),
            ui.button({
              key: "remove",
              text: busy === "remove" ? "移除中…" : "移除",
              size: "small",
              variant: "danger",
              loading: busy === "remove",
              disabled,
              onPress: view.Handler(() => remove()),
            }),
          ]),
        )

        if (models.length > 0) {
          const options = models.map((m) => ({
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
        const statusText = status || "点击“识别模型”列出可用模型；“测试”发送一次最小对话；“保存”写入全局配置。"
        rows.push(ui.text(statusText, { size: 12, color: statusColor, w: 460 }))

        return ui.col({ gap: 8 }, rows.flat())
      })
    },
  })

  loadState()
})
