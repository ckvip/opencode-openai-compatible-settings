import { Rpc } from "@opencode/plugin/rpc"

const modelItem = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
  },
  required: ["id", "name"],
  additionalProperties: false,
} as const

const serviceItem = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    providerID: { type: "string" },
    baseURL: { type: "string" },
    apiKey: { type: "string" },
    model: { type: "string" },
    enabled: { type: "boolean" },
    saved: { type: "boolean" },
    models: { type: "array", items: modelItem },
    updatedAt: { type: "string" },
  },
  required: ["id", "name", "providerID", "baseURL", "apiKey", "model", "enabled", "saved", "models", "updatedAt"],
  additionalProperties: false,
} as const

const routeItem = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    count: { type: "integer" },
    lastError: { type: "string" },
  },
  required: ["providerID", "count", "lastError"],
  additionalProperties: false,
} as const

const pollingState = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    poolProviderID: { type: "string" },
    port: { type: "integer" },
    strategy: { type: "string" },
    poolURL: { type: "string" },
  },
  required: ["enabled", "poolProviderID", "port", "strategy", "poolURL"],
  additionalProperties: false,
} as const

const gatewayState = {
  type: "object",
  properties: {
    running: { type: "boolean" },
    port: { type: "integer" },
    external: { type: "boolean" },
    error: { type: "string" },
    routes: { type: "array", items: routeItem },
  },
  required: ["running", "port", "external", "error", "routes"],
  additionalProperties: false,
} as const

const pluginState = {
  type: "object",
  properties: {
    configPath: { type: "string" },
    activeServiceId: { type: "string" },
    services: { type: "array", items: serviceItem },
    polling: pollingState,
    gateway: gatewayState,
  },
  required: ["configPath", "activeServiceId", "services", "polling", "gateway"],
  additionalProperties: false,
} as const

const stateResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
    state: pluginState,
  },
  required: ["ok", "message", "state"],
  additionalProperties: false,
} as const

const discoverResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
    baseURL: { type: "string" },
    modelsURL: { type: "string" },
    models: { type: "array", items: modelItem },
  },
  required: ["ok", "message", "baseURL", "modelsURL", "models"],
  additionalProperties: false,
} as const

const testResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
    baseURL: { type: "string" },
    model: { type: "string" },
    reply: { type: "string" },
    latencyMs: { type: "integer" },
    totalTokens: { type: "integer" },
  },
  required: ["ok", "message", "baseURL", "model", "reply", "latencyMs", "totalTokens"],
  additionalProperties: false,
} as const

export const OpenAICompatibleRpc = Rpc.define({
  id: "openai-compatible",
  methods: {
    getState: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: stateResult,
    },
    discover: {
      input: {
        type: "object",
        properties: {
          baseURL: { type: "string" },
          apiKey: { type: "string" },
        },
        required: ["baseURL"],
        additionalProperties: false,
      },
      output: discoverResult,
    },
    test: {
      input: {
        type: "object",
        properties: {
          baseURL: { type: "string" },
          apiKey: { type: "string" },
          model: { type: "string" },
        },
        required: ["baseURL"],
        additionalProperties: false,
      },
      output: testResult,
    },
    saveService: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          baseURL: { type: "string" },
          apiKey: { type: "string" },
          providerID: { type: "string" },
          model: { type: "string" },
        },
        required: ["baseURL"],
        additionalProperties: false,
      },
      output: stateResult,
    },
    removeService: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      output: stateResult,
    },
    setEnabled: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          enabled: { type: "boolean" },
        },
        required: ["id", "enabled"],
        additionalProperties: false,
      },
      output: stateResult,
    },
    setPolling: {
      input: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          port: { type: "string" },
          poolProviderID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: stateResult,
    },
  },
  events: {},
})
