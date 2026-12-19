import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const rpcState = vi.hoisted(() => ({ current: null as unknown }))
const paidState = vi.hoisted(() => ({ fetch: null as unknown }))
vi.mock("@/lib/agent-wallet/chain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-wallet/chain")>()),
  createWalletRpc: () => rpcState.current,
}))
vi.mock("@/lib/orchestration/wallet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/orchestration/wallet")>()),
  createOrchestratorFetch: () => paidState.fetch,
}))
// Google sign-in: no session unless a test signs the person in.
const userAuth = vi.hoisted(() => ({ getSessionUser: vi.fn(), isGoogleConfigured: vi.fn() }))
vi.mock("@/lib/auth/user-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/user-auth")>()),
  getSessionUser: userAuth.getSessionUser,
  isGoogleConfigured: userAuth.isGoogleConfigured,
}))

import { POST as mcpPost, GET as mcpGet, DELETE as mcpDelete, OPTIONS as mcpOptions } from "@/app/api/mcp/route"
import { GET as prmRoot, OPTIONS as prmOptions } from "@/app/.well-known/oauth-protected-resource/route"
import { GET as prmPath, OPTIONS as prmPathOptions } from "@/app/.well-known/oauth-protected-resource/api/mcp/route"
import { GET as asMeta, OPTIONS as asOptions } from "@/app/.well-known/oauth-authorization-server/route"
import { POST as register, OPTIONS as registerOptions } from "@/app/api/mcp/oauth/register/route"
import { POST as token, OPTIONS as tokenOptions } from "@/app/api/mcp/oauth/token/route"
import { POST as revoke, OPTIONS as revokeOptions } from "@/app/api/mcp/oauth/revoke/route"
import { POST as authorize } from "@/app/api/mcp/oauth/authorize/route"
import { GET as grantsGet, DELETE as grantsDelete } from "@/app/api/mcp/grants/route"
import { POST as handOpenRouter } from "@/app/api/mcp/grants/[id]/openrouter/route"
import { POST as approvalsPost } from "@/app/api/mcp/approvals/route"
import { AGENT_WALLET_COOKIE, agentWalletCookie, createAgentWallet } from "@/lib/agent-wallet/cookie"
import { BROWSER_ID_COOKIE, browserIdCookie } from "@/lib/identity/browser-id"
import { OPENROUTER_COOKIE } from "@/lib/connections/openrouter"
import { seal } from "@/lib/connections/sealed-cookie"
import { evaluateAuth, isMcpRoute, isPublicMcpDoor } from "@/lib/auth/middleware"
import { PUBLIC_MCP_PATH } from "@/lib/mcp/config"
import { OWNER_HEADER, verifyOwnerAttestation } from "@/lib/orchestration/owner-attestation"
import { browserOwner, ownerTagFor } from "@/lib/solana/agent-owner"
import { createApproval, getApproval } from "@/lib/mcp/approvals"
import { createMemoryStore, setKvStoreForTests, type KvStore } from "@/lib/security/kv-store"
import { fakeWalletRpc } from "@/__tests__/helpers/fake-wallet-rpc"
import { ORIGIN, REDIRECT, UID, pkcePair } from "@/__tests__/helpers/mcp"

function cookieHeader(cookies: Array<{ name: string; value: string }>) {
  return cookies.map((c) => `${c.name}=${encodeURIComponent(c.value)}`).join("; ")
}

const PERSON_KEY = "sk-or-v1-person-login-key"

/** The person's OpenRouter login, as the OpenRouter callback stores it. */
function openRouterCookie() {
  return { name: OPENROUTER_COOKIE, value: seal({ key: PERSON_KEY, connectedAt: "2026-12-01T00:00:00.000Z" }) }
}

function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, ...headers }, body: new URLSearchParams(fields).toString() })
}

function rpc(body: unknown, accessToken?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" }
  if (accessToken) headers.authorization = `Bearer ${accessToken}`
  return mcpPost(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers, body: JSON.stringify(body) }))
}

async function registerClient(): Promise<string> {
  const res = await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT] }) }))
  expect(res.status).toBe(201)
  return (await res.json()).client_id
}

function consentFields(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return {
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "agents:read agents:hire",
    resource: `${ORIGIN}/api/mcp`,
    ...extra,
  }
}

describe("MCP routes", () => {
  const env = { ...process.env }
  let store: KvStore
  beforeEach(async () => {
    delete process.env.CONNECTIONS_SECRET
    delete process.env.CONNECTIONS_SECRET_PREVIOUS
    delete process.env.MCP_PUBLIC_ORIGIN
    delete process.env.ORCHESTRATOR_X402_BASE_URL
    process.env.BETTER_AUTH_SECRET = "mcp-routes-secret"
    // No hosted model unless a test sets MCP_AGENT_API_KEY; AI_GATEWAY_API_KEY never turns it on.
    process.env.AI_GATEWAY_API_KEY = "gw-test-key-123"
    delete process.env.MCP_AGENT_API_KEY
    delete process.env.MCP_HOSTED_ENABLED
    store = createMemoryStore()
    setKvStoreForTests(store)
    rpcState.current = (await fakeWalletRpc()).rpc
    paidState.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, result: "respuesta", receipt: { transaction: "sigABC" } })))
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    userAuth.getSessionUser.mockReset().mockResolvedValue(null)
    userAuth.isGoogleConfigured.mockReset().mockReturnValue(false)
  })
  afterEach(() => {
    process.env = { ...env }
    setKvStoreForTests(null)
    vi.restoreAllMocks()
  })

  /** Consent in the browser (with or without cookies), then the code exchange. */
  async function connect(cookies = "") {
    const clientId = await registerClient()
    const { verifier, challenge } = pkcePair()
    const res = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, challenge), decision: "approve", cap: "0.05", team: JSON.stringify([{ id: "dev", name: "Dev", role: "Code", model: "x-ai/grok-4" }]) }, cookies ? { cookie: cookies } : {}))
    expect(res.status).toBe(303)
    const location = new URL(res.headers.get("location") as string)
    expect(location.origin + location.pathname).toBe(REDIRECT)
    expect(location.searchParams.get("state")).toBe("xyz")
    expect(location.searchParams.get("iss")).toBe(ORIGIN)
    const code = location.searchParams.get("code") as string
    const tokenRes = await token(form("/api/mcp/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: clientId }))
    expect(tokenRes.status).toBe(200)
    expect(tokenRes.headers.get("cache-control")).toBe("no-store")
    return { clientId, consent: res, tokens: await tokenRes.json() as { access_token: string; refresh_token: string; scope: string } }
  }

  it("publishes protected resource and authorization server metadata", async () => {
    const prm = await (await prmRoot(new Request(`${ORIGIN}/.well-known/oauth-protected-resource`))).json()
    expect(prm).toMatchObject({ resource: `${ORIGIN}/api/mcp`, authorization_servers: [ORIGIN], scopes_supported: ["agents:read", "agents:hire"], resource_documentation: `${ORIGIN}/connect` })
    expect(await (await prmPath(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/mcp`))).json()).toEqual(prm)
    const as = await (await asMeta(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json()
    expect(as).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/mcp/authorize`,
      token_endpoint: `${ORIGIN}/api/mcp/oauth/token`,
      registration_endpoint: `${ORIGIN}/api/mcp/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      service_documentation: `${ORIGIN}/connect`,
      authorization_response_iss_parameter_supported: true,
    })
    process.env.MCP_PUBLIC_ORIGIN = "https://agentic-city.vercel.app/"
    expect((await (await asMeta(new Request("http://internal:3000/.well-known/oauth-authorization-server"))).json()).issuer).toBe("https://agentic-city.vercel.app")
    for (const options of [prmOptions, prmPathOptions, asOptions, registerOptions, tokenOptions, revokeOptions, mcpOptions]) {
      const res = await options()
      expect(res.status).toBe(204)
      expect(res.headers.get("access-control-allow-origin")).toBe("*")
    }
  })

  it("registration validates its JSON", async () => {
    expect((await register(new Request(`${ORIGIN}/x`, { method: "POST", body: "not json" }))).status).toBe(400)
    expect((await register(new Request(`${ORIGIN}/x`, { method: "POST", body: "x".repeat(10_001) }))).status).toBe(400)
    const bad = await register(new Request(`${ORIGIN}/x`, { method: "POST", body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) }))
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toBe("invalid_redirect_uri")
    setKvStoreForTests({ ...store, set: vi.fn().mockRejectedValue(new Error("down")) })
    expect((await register(new Request(`${ORIGIN}/x`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) }))).status).toBe(503)
  })

  it("an MCP request without a token gets 401 pointing to the metadata", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    expect(res.status).toBe(401)
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp", scope="agents:read agents:hire"`)
    const bad = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "acma_" + "x".repeat(43))
    expect(bad.status).toBe(401)
    expect(bad.headers.get("www-authenticate")).toContain('error="invalid_token"')
    expect((await mcpGet(new Request(`${ORIGIN}/api/mcp`))).status).toBe(401)
    expect((await mcpGet(new Request(`${ORIGIN}/api/mcp`, { headers: { authorization: "Bearer x" } }))).status).toBe(405)
    expect((await mcpDelete()).status).toBe(405)
  })

  it("the consent creates the browser's wallet and cookies, and the client can use the tools", async () => {
    const { consent, tokens } = await connect()
    const setCookies = consent.headers.getSetCookie().join("\n")
    expect(setCookies).toContain(`${AGENT_WALLET_COOKIE}=`)
    expect(setCookies).toContain(`${BROWSER_ID_COOKIE}=`)
    expect(tokens.scope).toBe("agents:read agents:hire")

    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, tokens.access_token)
    expect(init.status).toBe(200)
    expect((await init.json()).result.serverInfo.name).toBe("agentic-city")

    // One connector holds the whole city: the hire tools plus the public city tools.
    const toolList = await rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, tokens.access_token)
    expect(toolList.status).toBe(200)
    const toolNames = ((await toolList.json()).result.tools as Array<{ name: string }>).map((tool) => tool.name)
    expect(toolNames).toEqual(["my_team", "get_agent_reputation", "hire_agent", "wallet_status", "front_door", "official_facts", "look", "browse", "search"])

    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "my_team", arguments: {} } }, tokens.access_token)
    const listed = JSON.parse((await list.json()).result.content[0].text)
    expect(listed.agents).toEqual([{ id: "dev", name: "Dev", role: "Code" }])

    const status = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "wallet_status", arguments: {} } }, tokens.access_token)
    const wallet = JSON.parse((await status.json()).result.content[0].text)
    expect(wallet.caps.thisClientPerDayUsdc).toBe("0.05")
    expect(wallet.balanceUsdc).toBe("0")

    // No OpenRouter login and no hosted model: reading works, hiring says where to connect one.
    expect(wallet.model).toBe("none")
    const hire = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)
    const hired = (await hire.json()).result
    expect(hired.isError).toBe(true)
    expect(hired.content[0].text).toContain(`${ORIGIN}/connect`)
    expect(paidState.fetch).not.toHaveBeenCalled()
  })

  it("an empty wallet is refused before paying, with the funding link", async () => {
    const { tokens } = await connect(cookieHeader([openRouterCookie()]))
    const hire = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)
    const hired = (await hire.json()).result
    expect(hired.isError).toBe(true)
    expect(hired.content[0].text).toContain(`${ORIGIN}/connect#contratar`)
    expect(paidState.fetch).not.toHaveBeenCalled()
  })

  it("a funded wallet hires over MCP with the person's OpenRouter login and returns the receipt", async () => {
    // With an 8004 owner secret the browser has an owner tag, which the payment attests.
    process.env.SOLANA_SERVER_SECRET = "routes-owner-secret"
    const wallet = await createAgentWallet(UID)
    rpcState.current = (await fakeWalletRpc({ balances: { [wallet.address]: BigInt(30_000) } })).rpc
    const { tokens } = await connect(cookieHeader([agentWalletCookie(wallet), browserIdCookie(UID), openRouterCookie()]))
    const hire = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)
    const result = (await hire.json()).result
    expect(result.isError).toBeFalsy()
    expect(result.content[0].text).toContain("sigABC")
    expect(result.content[0].text).toContain("x-ai/grok-4 (the person's OpenRouter)")
    const [url, init] = (paidState.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${ORIGIN}/api/x402/agents/dev/task`)
    expect(JSON.parse(String(init.body)).agent).toEqual({ name: "Dev", role: "Code", connection: { provider: "openrouter", model: "x-ai/grok-4", apiKey: PERSON_KEY } })
    const header = (init.headers as Record<string, string>)[OWNER_HEADER]
    expect(verifyOwnerAttestation(header, { agentId: "dev", task: "hola", rail: "solana" })).toEqual({ ownerTag: browserOwner(UID)?.tag })
    expect(browserOwner(UID)?.tag).toMatch(/^[0-9a-f]{20}$/)
  })

  it("without the person's OpenRouter, an operator's MCP_AGENT_API_KEY makes the hosted model the fallback", async () => {
    process.env.MCP_AGENT_API_KEY = "mcp-operator-key-123"
    const wallet = await createAgentWallet(UID)
    rpcState.current = (await fakeWalletRpc({ balances: { [wallet.address]: BigInt(30_000) } })).rpc
    const { tokens } = await connect(cookieHeader([agentWalletCookie(wallet), browserIdCookie(UID)]))
    const hire = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)
    expect((await hire.json()).result.isError).toBeFalsy()
    const [, init] = (paidState.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).agent).toEqual({ name: "Dev", role: "Code", hosted: true })
  })

  it("the consent refuses cross-site posts, and denial goes back to the client", async () => {
    const clientId = await registerClient()
    const { challenge } = pkcePair()
    const cross = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, challenge), decision: "approve" }, { origin: "https://evil.example" }))
    expect(cross.status).toBe(403)
    const denied = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, challenge), decision: "deny" }))
    expect(denied.status).toBe(303)
    expect(new URL(denied.headers.get("location") as string).searchParams.get("error")).toBe("access_denied")
    const unknown = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields("mcpc_" + "z".repeat(43), challenge), decision: "approve" }))
    expect(unknown.status).toBe(400)
    expect(await unknown.text()).toContain("no está registrado")
    // A tampered form (it never passed the consent page's checks) is shown, not redirected.
    const badMethod = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, challenge, { code_challenge_method: "plain" }), decision: "approve" }))
    expect(badMethod.status).toBe(400)
    expect(badMethod.headers.get("location")).toBeNull()
  })

  it("an attacker-registered client cannot use the authorization flow as an open redirect", async () => {
    const res = await register(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "POST", body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://evil.example/phish"] }) }))
    const clientId = (await res.json()).client_id as string
    const broken: Array<Record<string, string>> = [
      { response_type: "token" },
      { code_challenge: "" },
      { code_challenge_method: "plain" },
      { scope: "openid" },
      { resource: "https://evil.example/api/mcp" },
    ]
    for (const extra of broken) {
      for (const decision of ["approve", "deny"]) {
        const post = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, pkcePair().challenge, { redirect_uri: "https://evil.example/phish", ...extra }), decision }))
        expect(post.status).toBe(400)
        expect(post.headers.get("location")).toBeNull()
      }
    }
    // Only a valid request that the person explicitly denies goes back to the client.
    const denied = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, pkcePair().challenge, { redirect_uri: "https://evil.example/phish" }), decision: "deny" }))
    expect(denied.status).toBe(303)
    expect(new URL(denied.headers.get("location") as string).searchParams.get("iss")).toBe(ORIGIN)
  })

  it("the consent needs a sealing secret for the wallet", async () => {
    const clientId = await registerClient()
    delete process.env.BETTER_AUTH_SECRET
    const res = await authorize(form("/api/mcp/oauth/authorize", { ...consentFields(clientId, pkcePair().challenge), decision: "approve" }))
    expect(res.status).toBe(503)
  })

  it("token endpoint: refresh, unsupported grants, store errors", async () => {
    const { clientId, tokens } = await connect()
    // RFC 8707: a refresh for another resource is refused and does not use up the token.
    const foreign = await token(form("/api/mcp/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: "https://other.example/api/mcp" }))
    expect(foreign.status).toBe(400)
    expect((await foreign.json()).error).toBe("invalid_target")
    const refreshed = await token(form("/api/mcp/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: `${ORIGIN}/api/mcp` }))
    expect(refreshed.status).toBe(200)
    const reused = await token(new Request(`${ORIGIN}/api/mcp/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }) }))
    expect(reused.status).toBe(400)
    expect((await reused.json()).error).toBe("invalid_grant")
    expect((await token(form("/api/mcp/oauth/token", { grant_type: "password" }))).status).toBe(400)
    expect((await token(new Request(`${ORIGIN}/x`, { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" }))).status).toBe(400)
    setKvStoreForTests({ ...store, get: vi.fn().mockRejectedValue(new Error("down")), set: vi.fn().mockRejectedValue(new Error("down")) })
    expect((await token(form("/api/mcp/oauth/token", { grant_type: "refresh_token", refresh_token: "acmr_" + "a".repeat(43), client_id: clientId }))).status).toBe(503)
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "acma_" + "a".repeat(43))).status).toBe(503)
  })

  it("revocation endpoint ends the connection", async () => {
    const { tokens } = await connect()
    expect((await revoke(form("/api/mcp/oauth/revoke", {}))).status).toBe(400)
    expect((await revoke(form("/api/mcp/oauth/revoke", { token: tokens.refresh_token }))).status).toBe(200)
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tokens.access_token)).status).toBe(401)
    setKvStoreForTests({ ...store, get: vi.fn().mockRejectedValue(new Error("down")), del: vi.fn().mockRejectedValue(new Error("down")) })
    expect((await revoke(form("/api/mcp/oauth/revoke", { token: tokens.refresh_token }))).status).toBe(503)
  })

  it("the wallet panel lists and disconnects this browser's clients", async () => {
    const wallet = await createAgentWallet(UID)
    const cookies = cookieHeader([agentWalletCookie(wallet), browserIdCookie(UID), openRouterCookie()])
    const { tokens } = await connect(cookies)
    const listed = await (await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: cookies } }))).json()
    expect(listed.clients).toHaveLength(1)
    expect(listed.clients[0]).toMatchObject({ clientName: "Claude Code", capUsdc: "0.05", ownModel: true })
    expect(JSON.stringify(listed)).not.toContain("wallet")
    expect(JSON.stringify(listed)).not.toContain(PERSON_KEY)
    // The grant keeps the OpenRouter key sealed, never in clear.
    const stored = await store.get(`mcp:grant:${listed.clients[0].id}`)
    expect(JSON.parse(stored as string).openrouter).toMatchObject({ iv: expect.any(String), tag: expect.any(String), ct: expect.any(String) })
    expect(stored).not.toContain(PERSON_KEY)

    expect((await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: cookies, origin: "https://evil.example" } }))).status).toBe(403)
    expect(await (await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`))).json()).toEqual({ ok: true, clients: [], google: { enabled: false, signedIn: false }, openrouterConnected: false })

    const del = (body: unknown, headers: Record<string, string>) => grantsDelete(new Request(`${ORIGIN}/api/mcp/grants`, { method: "DELETE", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }))
    expect((await del({ id: listed.clients[0].id }, { cookie: cookies })).status).toBe(403) // no Origin: not strict same-origin
    expect((await del({ id: listed.clients[0].id }, { origin: ORIGIN })).status).toBe(404) // no browser id
    expect((await del({ id: "f".repeat(32) }, { cookie: cookies, origin: ORIGIN })).status).toBe(404)
    expect((await del({ id: listed.clients[0].id }, { cookie: cookies, origin: ORIGIN })).status).toBe(200)
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tokens.access_token)).status).toBe(401)
    // Revoking deleted the grant with its sealed wallet seed and OpenRouter key.
    expect(await store.get(`mcp:grant:${listed.clients[0].id}`)).toBeNull()

    setKvStoreForTests({ ...store, get: vi.fn().mockRejectedValue(new Error("down")) })
    expect((await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: cookies } }))).status).toBe(503)
    expect((await del({ id: listed.clients[0].id }, { cookie: cookies, origin: ORIGIN })).status).toBe(503)
  })

  it("OpenRouter connected after the approval reaches the client on its next request, without reconnecting it", async () => {
    const wallet = await createAgentWallet(UID)
    rpcState.current = (await fakeWalletRpc({ balances: { [wallet.address]: BigInt(30_000) } })).rpc
    const without = cookieHeader([agentWalletCookie(wallet), browserIdCookie(UID)])
    const withOpenRouter = cookieHeader([agentWalletCookie(wallet), browserIdCookie(UID), openRouterCookie()])
    const { tokens } = await connect(without)

    // No model yet: hire_agent says where to hand one over, and nothing is paid.
    const before = (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)).json()).result
    expect(before.isError).toBe(true)
    expect(paidState.fetch).not.toHaveBeenCalled()

    const listed = await (await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: without } }))).json()
    expect(listed.openrouterConnected).toBe(false)
    expect(listed.clients[0]).toMatchObject({ ownModel: false, pendingOwnModel: false })
    const id = listed.clients[0].id as string
    const hand = (grantId: string, headers: Record<string, string>) =>
      handOpenRouter(new Request(`${ORIGIN}/api/mcp/grants/${grantId}/openrouter`, { method: "POST", headers }), { params: Promise.resolve({ id: grantId }) })

    expect((await hand(id, { cookie: withOpenRouter })).status).toBe(403) // no Origin: not strict same-origin
    expect((await hand(id, { cookie: withOpenRouter, origin: "https://evil.example" })).status).toBe(403)
    const noLogin = await hand(id, { cookie: without, origin: ORIGIN })
    expect(noLogin.status).toBe(409)
    expect((await noLogin.json()).error).toContain("OpenRouter")
    expect((await hand(id, { cookie: cookieHeader([browserIdCookie("b".repeat(32)), openRouterCookie()]), origin: ORIGIN })).status).toBe(404) // another browser
    expect((await hand(id, { origin: ORIGIN, cookie: cookieHeader([openRouterCookie()]) })).status).toBe(404) // no browser id
    expect((await hand("f".repeat(32), { cookie: withOpenRouter, origin: ORIGIN })).status).toBe(404)

    const ok = await hand(id, { cookie: withOpenRouter, origin: ORIGIN })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, pending: true })
    const pending = await (await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: withOpenRouter } }))).json()
    expect(pending.openrouterConnected).toBe(true)
    expect(pending.clients[0]).toMatchObject({ ownModel: false, pendingOwnModel: true })
    expect(JSON.stringify(pending)).not.toContain(PERSON_KEY)
    expect(await store.get(`mcp:grant-or-pending:${id}`)).not.toContain(PERSON_KEY)

    // The same access token: the next hire answers with the person's OpenRouter.
    const hire = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)
    expect((await hire.json()).result.isError).toBeFalsy()
    const [, init] = (paidState.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).agent).toEqual({ name: "Dev", role: "Code", connection: { provider: "openrouter", model: "x-ai/grok-4", apiKey: PERSON_KEY } })
    expect(await store.get(`mcp:grant-or-pending:${id}`)).toBeNull()
    const after = await (await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: without } }))).json()
    expect(after.clients[0]).toMatchObject({ ownModel: true, pendingOwnModel: false })

    // Disconnecting with a key still waiting deletes it too.
    expect((await hand(id, { cookie: withOpenRouter, origin: ORIGIN })).status).toBe(200)
    expect((await grantsDelete(new Request(`${ORIGIN}/api/mcp/grants`, { method: "DELETE", headers: { "content-type": "application/json", cookie: without, origin: ORIGIN }, body: JSON.stringify({ id }) }))).status).toBe(200)
    expect(await store.get(`mcp:grant-or-pending:${id}`)).toBeNull()
    expect((await hand(id, { cookie: withOpenRouter, origin: ORIGIN })).status).toBe(404)

    setKvStoreForTests({ ...store, get: vi.fn().mockRejectedValue(new Error("down")) })
    expect((await hand(id, { cookie: withOpenRouter, origin: ORIGIN })).status).toBe(503)
  })

  describe("connections owned by the Google account", () => {
    const OTHER_UID = "b".repeat(32)
    const signIn = (email: string | null) => {
      userAuth.getSessionUser.mockResolvedValue(email ? { name: "Ana", email, image: null } : null)
    }
    const list = async (cookies: string) => (await (await grantsGet(new Request(`${ORIGIN}/api/mcp/grants`, { headers: { cookie: cookies } }))).json()) as { clients: Array<{ id: string; google: boolean; thisBrowser: boolean }>; google: { enabled: boolean; signedIn: boolean } }
    const del = (id: string, cookies: string) => grantsDelete(new Request(`${ORIGIN}/api/mcp/grants`, { method: "DELETE", headers: { "content-type": "application/json", origin: ORIGIN, cookie: cookies }, body: JSON.stringify({ id }) }))

    beforeEach(() => {
      process.env.SOLANA_SERVER_SECRET = "routes-owner-secret"
      userAuth.isGoogleConfigured.mockReturnValue(true)
    })

    it("the consent stores the Google owner when signed in, and the browser owner when not", async () => {
      const mine = cookieHeader([browserIdCookie(UID)])
      signIn("Ana@Example.com")
      await connect(mine)
      signIn(null)
      await connect(mine)
      const grants = await Promise.all((await list(mine)).clients.map(async (client) => JSON.parse(await store.get(`mcp:grant:${client.id}`) as string)))
      expect(grants).toHaveLength(2)
      expect(grants.map((grant) => grant.owner)).toEqual(expect.arrayContaining([
        { kind: "google", tag: ownerTagFor("google:ana@example.com") },
        { kind: "browser", tag: browserOwner(UID)?.tag },
      ]))
      // The wallet and the per-browser spend stay with this browser; no email is stored.
      expect(grants.every((grant) => grant.uid === UID)).toBe(true)
      expect(JSON.stringify(grants).toLowerCase()).not.toContain("ana@example.com")
    })

    it("an MCP hire from a Google-owned grant attests the Google owner, like the chat", async () => {
      const wallet = await createAgentWallet(UID)
      rpcState.current = (await fakeWalletRpc({ balances: { [wallet.address]: BigInt(30_000) } })).rpc
      signIn("ana@example.com")
      const { tokens } = await connect(cookieHeader([agentWalletCookie(wallet), browserIdCookie(UID), openRouterCookie()]))
      signIn(null)
      const hire = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hire_agent", arguments: { agentId: "dev", task: "hola" } } }, tokens.access_token)
      expect((await hire.json()).result.isError).toBeFalsy()
      const [, init] = (paidState.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
      const header = (init.headers as Record<string, string>)[OWNER_HEADER]
      expect(verifyOwnerAttestation(header, { agentId: "dev", task: "hola", rail: "solana" })).toEqual({ ownerTag: ownerTagFor("google:ana@example.com") })
    })

    it("a second browser signed into the same account lists and disconnects it; others cannot", async () => {
      const mine = cookieHeader([browserIdCookie(UID)])
      const other = cookieHeader([browserIdCookie(OTHER_UID)])
      signIn("ana@example.com")
      const { tokens } = await connect(mine)
      signIn(null)
      await connect(mine) // only this browser's

      // The other browser, signed in as Ana: only the account's connection, marked as from elsewhere.
      signIn("ana@example.com")
      const seen = await list(other)
      expect(seen.google).toEqual({ enabled: true, signedIn: true })
      expect(seen.clients.map((client) => [client.google, client.thisBrowser])).toEqual([[true, false]])
      const id = seen.clients[0].id
      // A browser with no id yet, signed in, lists the account's connections too.
      expect((await list("")).clients.map((client) => client.id)).toEqual([id])

      // Signed out, or signed in as someone else, the other browser sees nothing and cannot revoke.
      signIn(null)
      expect(await list(other)).toEqual({ ok: true, clients: [], google: { enabled: true, signedIn: false }, openrouterConnected: false })
      expect((await del(id, other)).status).toBe(404)
      signIn("bob@example.com")
      expect((await list(other)).clients).toEqual([])
      expect((await del(id, other)).status).toBe(404)
      expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tokens.access_token)).status).toBe(200)

      // Ana disconnects it from the other browser: gone for the first browser too.
      signIn("ana@example.com")
      expect((await del(id, other)).status).toBe(200)
      expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, tokens.access_token)).status).toBe(401)
      signIn(null)
      const left = await list(mine)
      expect(left.clients.map((client) => [client.google, client.thisBrowser])).toEqual([[false, true]])
    })
  })

  it("approvals are decided only from the owning browser, same-origin", async () => {
    const approval = await createApproval(store, { grantId: "g".repeat(32), uid: UID, clientName: "Claude Code", agentId: "dev", agentName: "Dev", amountMicro: 10_000, reason: "grant", capMicro: 10_000, task: "hola" })
    const mine = cookieHeader([browserIdCookie(UID)])
    const other = cookieHeader([browserIdCookie("b".repeat(32))])
    const location = (res: Response) => res.headers.get("location")
    expect(location(await approvalsPost(form("/api/mcp/approvals", { id: approval.id, decision: "approve" }, { cookie: mine, origin: "https://evil.example" })))).toContain("result=cross-site")
    expect(location(await approvalsPost(form("/api/mcp/approvals", { id: approval.id, decision: "approve" })))).toContain("result=not-yours")
    expect(location(await approvalsPost(form("/api/mcp/approvals", { id: approval.id, decision: "approve" }, { cookie: other })))).toContain("result=invalid")
    expect(location(await approvalsPost(form("/api/mcp/approvals", { id: approval.id, decision: "approve" }, { cookie: mine })))).toContain("result=approved")
    expect((await getApproval(store, approval.id))?.status).toBe("approved")
    expect(location(await approvalsPost(form("/api/mcp/approvals", { id: approval.id, decision: "reject" }, { cookie: mine })))).toContain("result=invalid")
    setKvStoreForTests({ ...store, get: vi.fn().mockRejectedValue(new Error("down")) })
    expect(location(await approvalsPost(form("/api/mcp/approvals", { id: approval.id, decision: "reject" }, { cookie: mine })))).toContain("result=unavailable")
  })

  it("the middleware lets MCP routes through without an API key, in their own rate bucket", async () => {
    expect(isMcpRoute("/api/mcp")).toBe(true)
    expect(isMcpRoute("/api/mcp/oauth/token")).toBe(true)
    expect(isMcpRoute("/api/mcpx")).toBe(false)
    const result = await evaluateAuth(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: { authorization: "Bearer acma_whatever", "x-real-ip": "203.0.113.77" } }))
    expect(result.allowed).toBe(true)
    expect(result.headers?.["X-RateLimit-Limit"]).toBe("60")
    const preflightCheck = await evaluateAuth(new Request(`${ORIGIN}/api/mcp/oauth/register`, { method: "OPTIONS", headers: { "x-real-ip": "203.0.113.78" } }))
    expect(preflightCheck.allowed).toBe(true)
  })

  it("the middleware lets the public door through with no key or token, outside the hire door's bucket", async () => {
    expect(isPublicMcpDoor(PUBLIC_MCP_PATH)).toBe(true)
    expect(isPublicMcpDoor("/api/mcp")).toBe(false)
    expect(isPublicMcpDoor("/api/mcp/public/x")).toBe(false)
    const ip = { "x-real-ip": "203.0.113.79" }
    for (let i = 0; i < 70; i++) {
      const door = await evaluateAuth(new Request(`${ORIGIN}${PUBLIC_MCP_PATH}`, { method: "POST", headers: ip }))
      expect(door.allowed).toBe(true)
    }
    // The public door spent nothing from the hire door's per-IP bucket.
    const hire = await evaluateAuth(new Request(`${ORIGIN}/api/mcp`, { method: "POST", headers: ip }))
    expect(hire.allowed).toBe(true)
    expect(hire.headers?.["X-RateLimit-Remaining"]).toBe("59")
  })
})
