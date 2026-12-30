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

const stateResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
    baseURL: { type: "string" },
    apiKey: { type: "string" },
    providerID: { type: "string" },
    model: { type: "string" },
    configPath: { type: "string" },
    models: { type: "array", items: modelItem },
  },
  required: ["ok", "message", "baseURL", "apiKey", "providerID", "model", "configPath", "models"],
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

const saveResult = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
    providerID: { type: "string" },
    baseURL: { type: "string" },
    configPath: { type: "string" },
    models: { type: "array", items: modelItem },
  },
  required: ["ok", "message", "providerID", "baseURL", "configPath", "models"],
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
    save: {
      input: {
        type: "object",
        properties: {
          baseURL: { type: "string" },
          apiKey: { type: "string" },
          providerID: { type: "string" },
          model: { type: "string" },
        },
        required: ["baseURL"],
        additionalProperties: false,
      },
      output: saveResult,
    },
    remove: {
      input: {
        type: "object",
        properties: {
          providerID: { type: "string" },
        },
        required: ["providerID"],
        additionalProperties: false,
      },
      output: saveResult,
    },
  },
  events: {},
})
