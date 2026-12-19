import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"

const navigation = vi.hoisted(() => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`)
  }),
  permanentRedirect: vi.fn((url: string) => {
    throw new Error(`permanentRedirect:${url}`)
  }),
}))
vi.mock("next/navigation", () => navigation)
const owner = vi.hoisted(() => ({ resolve: vi.fn(async (): Promise<{ kind: "google" | "browser"; tag: string } | null> => null) }))
vi.mock("@/lib/solana/agent-owner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/solana/agent-owner")>()),
  resolveAgentOwner: owner.resolve,
}))
vi.mock("@/lib/mcp/page-request", () => ({
  pageRequest: async (path: string) => new Request(`https://agentic-city.test${path}`),
}))

import AuthorizePage from "@/app/mcp/authorize/page"
import McpPage from "@/app/mcp/page"
import { registerClient } from "@/lib/mcp/oauth"
import { createMemoryStore, setKvStoreForTests, type KvStore } from "@/lib/security/kv-store"
import { ORIGIN, pkcePair } from "@/__tests__/helpers/mcp"

const EVIL = "https://evil.example/phish"

async function render(params: Record<string, string>): Promise<string> {
  const element = await AuthorizePage({ searchParams: Promise.resolve(params) })
  return renderToStaticMarkup(element)
}

describe("/mcp/authorize page", () => {
  const env = { ...process.env }
  let store: KvStore
  let clientId: string
  beforeEach(async () => {
    delete process.env.MCP_PUBLIC_ORIGIN
    delete process.env.MCP_AGENT_API_KEY
    store = createMemoryStore()
    setKvStoreForTests(store)
    navigation.redirect.mockClear()
    navigation.permanentRedirect.mockClear()
    // Anyone can register a client, with any https redirect URI.
    const registered = await registerClient(store, { client_name: "Claude", redirect_uris: [EVIL] })
    if (!registered.ok) throw new Error("registration failed")
    clientId = registered.client.client_id
  })
  afterEach(() => {
    process.env = { ...env }
    setKvStoreForTests(null)
  })

  const valid = () => ({
    response_type: "code",
    client_id: clientId,
    redirect_uri: EVIL,
    code_challenge: pkcePair().challenge,
    code_challenge_method: "S256",
    state: "s1",
  })

  it("an attacker-registered client cannot make it redirect without interaction", async () => {
    const broken: Array<Record<string, string>> = [
      { response_type: "token" },
      { code_challenge: "short" },
      { code_challenge_method: "plain" },
      { scope: "openid" },
      { resource: "https://evil.example/api/mcp" },
    ]
    for (const extra of broken) {
      const html = await render({ ...valid(), ...extra })
      expect(html).toContain("Pedido no válido")
      expect(html).not.toContain("evil.example")
      expect(html).not.toContain("<form")
    }
    expect(navigation.redirect).not.toHaveBeenCalled()
    expect(navigation.permanentRedirect).not.toHaveBeenCalled()
  })

  it("a valid request shows the Approve / Deny form and does not redirect", async () => {
    const html = await render(valid())
    expect(html).toContain("<form")
    expect(html).toContain("Aprobar")
    expect(html).toContain("Rechazar")
    expect(html).toContain(`value="${ORIGIN}/api/mcp"`)
    expect(navigation.redirect).not.toHaveBeenCalled()
  })

  it("says who will own the connection: this browser, or the Google account signed in", async () => {
    owner.resolve.mockResolvedValueOnce(null)
    expect(await render(valid())).toContain("Queda solo en este navegador")
    owner.resolve.mockResolvedValueOnce({ kind: "browser", tag: "0".repeat(20) })
    expect(await render(valid())).toContain("Queda solo en este navegador")
    owner.resolve.mockResolvedValueOnce({ kind: "google", tag: "a1".repeat(10) })
    const signedIn = await render(valid())
    expect(signedIn).toContain("Queda en tu cuenta de Google")
    expect(signedIn).not.toContain("Queda solo en este navegador")
  })
})

describe("/mcp page", () => {
  it("is a permanent redirect to the hire section of /connect", () => {
    expect(() => McpPage()).toThrow("permanentRedirect:/connect#contratar")
    expect(navigation.permanentRedirect).toHaveBeenCalledWith("/connect#contratar")
  })
})
