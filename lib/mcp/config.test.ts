import { describe, expect, it } from "vitest"
import { authorizationServerMetadata, clampGrantCap, CONNECT_HIRE_SECTION_PATH, DEFAULT_HOSTED_MAX_HIRES_PER_DAY, defaultGrantCapMicro, hostedHiresPerDay, hostedModelOffered, parseScopes, protectedResourceMetadata, publicOrigin } from "@/lib/mcp/config"
import { createMcpDeps } from "@/lib/mcp/deps"
import { errorRedirect, successRedirect } from "@/lib/mcp/oauth"
import { DEFAULT_OPENROUTER_MODEL, DEFAULT_ROSTER, agentModel, normalizeTeam, rosterFor } from "@/lib/mcp/roster"
import { resolveTarget } from "@/lib/orchestration/handoff"
import { browserOwner } from "@/lib/solana/agent-owner"

describe("MCP config", () => {
  it("defaults the client cap to 0.1 USDC/day, never above the browser cap", () => {
    expect(defaultGrantCapMicro({})).toBe(100_000)
    expect(defaultGrantCapMicro({ MCP_GRANT_MAX_USDC_PER_DAY: "0.3" })).toBe(300_000)
    expect(defaultGrantCapMicro({ MCP_GRANT_MAX_USDC_PER_DAY: "5" })).toBe(500_000)
    expect(defaultGrantCapMicro({ MCP_GRANT_MAX_USDC_PER_DAY: "nope" })).toBe(100_000)
    expect(defaultGrantCapMicro({ ORCHESTRATOR_MAX_USDC_PER_DAY: "0.05" })).toBe(50_000)
  })

  it("clamps a chosen cap to the browser cap", () => {
    expect(clampGrantCap("0.2", {})).toBe(200_000)
    expect(clampGrantCap("9", {})).toBe(500_000)
    expect(clampGrantCap("0", {})).toBe(100_000)
    expect(clampGrantCap(undefined, {})).toBe(100_000)
    expect(clampGrantCap("-1", {})).toBe(100_000)
  })

  it("parses scopes", () => {
    expect(parseScopes(null)).toEqual(["agents:read", "agents:hire"])
    expect(parseScopes("agents:hire agents:read")).toEqual(["agents:read", "agents:hire"])
    expect(parseScopes("agents:hire")).toEqual(["agents:hire"])
    expect(parseScopes("openid")).toBeNull()
  })

  it("uses the configured public origin when valid", () => {
    expect(publicOrigin("http://localhost:3919/api/mcp", {})).toBe("http://localhost:3919")
    expect(publicOrigin("http://internal/api/mcp", { MCP_PUBLIC_ORIGIN: "https://agentic-city.vercel.app" })).toBe("https://agentic-city.vercel.app")
    expect(publicOrigin("http://internal/api/mcp", { MCP_PUBLIC_ORIGIN: "https://x.example/path" })).toBe("http://internal")
    expect(protectedResourceMetadata("https://a.test").resource).toBe("https://a.test/api/mcp")
    expect(authorizationServerMetadata("https://a.test").grant_types_supported).toEqual(["authorization_code", "refresh_token"])
  })

  it("points the metadata documentation at /connect and advertises iss on redirects", () => {
    // There is no /docs page: /connect is the human page for both doors.
    expect(protectedResourceMetadata("https://a.test").resource_documentation).toBe("https://a.test/connect")
    const as = authorizationServerMetadata("https://a.test")
    expect(as.service_documentation).toBe("https://a.test/connect")
    // successRedirect and errorRedirect (the only redirects, after Approve or Deny) both set iss.
    expect(as.authorization_response_iss_parameter_supported).toBe(true)
    expect(new URL(successRedirect("http://localhost:1/cb", "code", "s", "https://a.test")).searchParams.get("iss")).toBe("https://a.test")
    expect(new URL(errorRedirect("http://localhost:1/cb", "access_denied", "no", "s", "https://a.test")).searchParams.get("iss")).toBe("https://a.test")
    expect(CONNECT_HIRE_SECTION_PATH).toBe("/connect#contratar")
  })
})

describe("MCP roster", () => {
  it("keeps only ids, names, roles and OpenRouter model ids of a team snapshot", () => {
    const team = normalizeTeam([
      { id: "worker-1", name: "Researcher\n", role: "Research", model: "anthropic/claude-sonnet-4", connection: { apiKey: "secret" } },
      { id: "worker-1", name: "Duplicate", role: "x" },
      { id: "bad id!", name: "Bad" },
      null,
      "nope",
      { id: "w2", name: "", role: "" },
      { id: "w3", name: "Free", role: "r", model: "meta-llama/llama-3.1-8b-instruct:free" },
      // A key in the model field is not a model id: it is dropped for the default.
      { id: "w4", name: "Leaky", role: "r", model: "sk-or-v1-secretkeyvalue" },
    ])
    expect(team).toEqual([
      { id: "worker-1", name: "Researcher", role: "Research", model: "anthropic/claude-sonnet-4" },
      { id: "w2", name: "w2", role: "General assistant", model: DEFAULT_OPENROUTER_MODEL },
      { id: "w3", name: "Free", role: "r", model: "meta-llama/llama-3.1-8b-instruct:free" },
      { id: "w4", name: "Leaky", role: "r", model: DEFAULT_OPENROUTER_MODEL },
    ])
    expect(JSON.stringify(team)).not.toContain("secret")
    // Agents of grants made before the model id existed answer with the default.
    expect(agentModel({ id: "old", name: "Old", role: "r" })).toBe(DEFAULT_OPENROUTER_MODEL)
    expect(agentModel(team[0])).toBe("anthropic/claude-sonnet-4")
    expect(DEFAULT_ROSTER.every((agent) => agent.model === DEFAULT_OPENROUTER_MODEL)).toBe(true)
    expect(normalizeTeam("x")).toEqual([])
    expect(normalizeTeam(Array.from({ length: 9 }, (_, i) => ({ id: `a${i}`, name: `A${i}` })))).toHaveLength(5)
  })

  it("falls back to the default roster and finds agents by id or name with the chat's resolveTarget", () => {
    expect(rosterFor([])).toBe(DEFAULT_ROSTER)
    expect(rosterFor(null)).toBe(DEFAULT_ROSTER)
    const find = (wanted: string) => {
      const resolved = resolveTarget(DEFAULT_ROSTER, wanted, null)
      return resolved.ok ? resolved.agent.id : null
    }
    expect(find("ANALYST")).toBe("analyst")
    expect(find("redactor")).toBe("writer")
    expect(find(" ")).toBeNull()
    expect(find("ghost")).toBeNull()
    // A name two agents share is refused, not guessed; an id still wins outright.
    const team = normalizeTeam([{ id: "a1", name: "Ana" }, { id: "a2", name: "ana" }])
    expect(resolveTarget(team, "Ana", null)).toEqual({ ok: false, refusal: expect.stringContaining("a1, a2") })
    expect(resolveTarget(team, "A2", null)).toMatchObject({ ok: true, agent: { id: "a2" } })
  })

  it("reads the server-wide daily ceiling on hosted hires", () => {
    expect(hostedHiresPerDay({})).toBe(DEFAULT_HOSTED_MAX_HIRES_PER_DAY)
    expect(hostedHiresPerDay({ MCP_HOSTED_MAX_HIRES_PER_DAY: "50" })).toBe(50)
    expect(hostedHiresPerDay({ MCP_HOSTED_MAX_HIRES_PER_DAY: "0" })).toBe(0)
    expect(hostedHiresPerDay({ MCP_HOSTED_MAX_HIRES_PER_DAY: "-3" })).toBe(DEFAULT_HOSTED_MAX_HIRES_PER_DAY)
    expect(hostedHiresPerDay({ MCP_HOSTED_MAX_HIRES_PER_DAY: "lots" })).toBe(DEFAULT_HOSTED_MAX_HIRES_PER_DAY)
  })

  it("offers the hosted model only when it is configured and its daily ceiling is above 0", () => {
    const key = { MCP_AGENT_API_KEY: "fake-hosted-key-123456" }
    expect(hostedModelOffered({})).toBe(false)
    expect(hostedModelOffered(key)).toBe(true)
    expect(hostedModelOffered({ ...key, MCP_HOSTED_MAX_HIRES_PER_DAY: "5" })).toBe(true)
    // 0 turns it off: no hosted promise on the consent page, wallet_status or hire_agent.
    expect(hostedModelOffered({ ...key, MCP_HOSTED_MAX_HIRES_PER_DAY: "0" })).toBe(false)
    expect(hostedModelOffered({ MCP_HOSTED_MAX_HIRES_PER_DAY: "5" })).toBe(false)
  })

  it("wires hostedReady off when the hosted ceiling is 0, so grants without OpenRouter get the no-model answer", () => {
    const uid = "a".repeat(32)
    const url = "http://localhost:3919/api/mcp"
    const key = { MCP_AGENT_API_KEY: "fake-hosted-key-123456" }
    expect(createMcpDeps(url, { uid }, { ...key }).hostedReady).toBe(true)
    const off = createMcpDeps(url, { uid }, { ...key, MCP_HOSTED_MAX_HIRES_PER_DAY: "0" })
    expect(off.hostedReady).toBe(false)
    expect(off.hostedHiresPerDay).toBe(0)
    expect(createMcpDeps(url, { uid }, {}).hostedReady).toBe(false)
  })

  it("takes the owner tag from the grant's owner, and from its browser for older grants", () => {
    const saved = process.env.SOLANA_SERVER_SECRET
    process.env.SOLANA_SERVER_SECRET = "mcp-deps-owner-secret"
    try {
      const uid = "a".repeat(32)
      const url = "http://localhost:3919/api/mcp"
      const google = { kind: "google" as const, tag: "c3".repeat(10) }
      expect(createMcpDeps(url, { uid, owner: google }, {}).ownerTag).toBe(google.tag)
      // A grant approved before owners were stored attests with its browser, as before.
      expect(createMcpDeps(url, { uid }, {}).ownerTag).toBe(browserOwner(uid)?.tag)
      expect(browserOwner(uid)?.tag).toMatch(/^[0-9a-f]{20}$/)
      delete process.env.SOLANA_SERVER_SECRET
      expect(createMcpDeps(url, { uid }, {}).ownerTag).toBeNull()
    } finally {
      if (saved === undefined) delete process.env.SOLANA_SERVER_SECRET
      else process.env.SOLANA_SERVER_SECRET = saved
    }
  })
})
