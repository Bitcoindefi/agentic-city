import { describe, expect, it } from "vitest"
import { hostedConnection } from "@/lib/orchestration/hosted-model"

describe("the city's hosted model", () => {
  it("is on only with an explicit MCP_AGENT_API_KEY", () => {
    expect(hostedConnection({})).toBeNull()
    // AI_GATEWAY_API_KEY belongs to jev: it never turns the hosted model on, with or without the old flag.
    expect(hostedConnection({ AI_GATEWAY_API_KEY: "gw-key-12345" })).toBeNull()
    expect(hostedConnection({ AI_GATEWAY_API_KEY: "gw-key-12345", MCP_HOSTED_ENABLED: "true" })).toBeNull()
    expect(hostedConnection({ MCP_AGENT_API_KEY: "short" })).toBeNull()
    expect(hostedConnection({ MCP_AGENT_API_KEY: "mcp-key-12345" })).toEqual({ provider: "vercel-ai-gateway", model: "openai/gpt-4o-mini", apiKey: "mcp-key-12345" })
  })

  it("takes the provider and model from the env", () => {
    expect(hostedConnection({ MCP_AGENT_PROVIDER: "openrouter", MCP_AGENT_MODEL: "x/y", MCP_AGENT_API_KEY: "or-key-12345", AI_GATEWAY_API_KEY: "ignored-123" }))
      .toEqual({ provider: "openrouter", model: "x/y", apiKey: "or-key-12345" })
    expect(hostedConnection({ MCP_AGENT_PROVIDER: "nope", MCP_AGENT_API_KEY: "k-12345678" })).toBeNull()
  })
})
