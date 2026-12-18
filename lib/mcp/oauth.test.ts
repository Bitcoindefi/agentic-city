import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createAgentWallet } from "@/lib/agent-wallet/cookie"
import { MAX_GRANTS_PER_BROWSER, TTL } from "@/lib/mcp/config"
import {
  approveAuthorization,
  authenticateAccessToken,
  bearerToken,
  checkAuthorizeRequest,
  exchangeCode,
  getClient,
  getGrant,
  grantOwner,
  indexKey,
  isAllowedRedirectUri,
  listGrants,
  openGrantOpenRouterKey,
  openGrantSeed,
  redirectHost,
  refreshTokens,
  registerClient,
  revokeGrant,
  revokeToken,
  setPendingOpenRouterKey,
} from "@/lib/mcp/oauth"
import { createMemoryStore, type KvStore } from "@/lib/security/kv-store"
import { browserOwner } from "@/lib/solana/agent-owner"
import { ORIGIN, REDIRECT, UID, authorizeParams, connectGrant, newClient, pkcePair } from "@/__tests__/helpers/mcp"

describe("MCP OAuth", () => {
  const env = { ...process.env }
  let clock = Date.parse("2026-10-02T12:00:00Z")
  let store: KvStore
  beforeEach(() => {
    delete process.env.CONNECTIONS_SECRET
    delete process.env.CONNECTIONS_SECRET_PREVIOUS
    process.env.BETTER_AUTH_SECRET = "mcp-oauth-secret"
    clock = Date.parse("2026-10-02T12:00:00Z")
    store = createMemoryStore(() => clock)
  })
  afterEach(() => {
    process.env = { ...env }
  })
  const now = () => new Date(clock)

  describe("dynamic client registration", () => {
    it("registers a public client with its redirect URIs", async () => {
      const result = await registerClient(store, { client_name: "Cursor <script>", redirect_uris: [REDIRECT, "cursor://anysphere.cursor-mcp/oauth/callback"], token_endpoint_auth_method: "client_secret_basic", client_uri: "https://cursor.com" })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.client.client_id).toMatch(/^mcpc_/)
      expect(result.client.client_name).toBe("Cursor script")
      expect(result.client.token_endpoint_auth_method).toBe("none")
      expect(result.client.client_uri).toBe("https://cursor.com")
      expect(await getClient(store, result.client.client_id)).toEqual(result.client)
      expect(await getClient(store, "nope")).toBeNull()
    })

    it("refuses unsafe or missing redirect URIs and unsupported grants", async () => {
      expect((await registerClient(store, null)).ok).toBe(false)
      expect(await registerClient(store, { redirect_uris: [] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" })
      expect(await registerClient(store, { redirect_uris: ["http://evil.example/cb"] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" })
      expect(await registerClient(store, { redirect_uris: [REDIRECT], grant_types: ["client_credentials"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" })
      expect(await registerClient(store, { redirect_uris: [REDIRECT], response_types: ["token"] })).toMatchObject({ ok: false, error: "invalid_client_metadata" })
      const unnamed = await registerClient(store, { redirect_uris: [REDIRECT] })
      expect(unnamed.ok && unnamed.client.client_name).toBe("Cliente MCP sin nombre")
    })

    it("an abandoned registration expires in a day; a client that exchanged a code keeps the long TTL", async () => {
      expect(TTL.pendingClientSeconds).toBe(24 * 60 * 60)
      const abandoned = await newClient(store, "Abandoned")
      // Completes an exchange: the registration is rewritten with TTL.clientSeconds.
      const { client: used } = await connectGrant(store, { now: now() })
      clock += (TTL.pendingClientSeconds - 60) * 1000
      expect(await getClient(store, abandoned.client_id)).not.toBeNull()
      clock += 120 * 1000
      expect(await getClient(store, abandoned.client_id)).toBeNull()
      expect(await getClient(store, used.client_id)).toEqual(used)
      clock += (TTL.clientSeconds - TTL.pendingClientSeconds - 120) * 1000 // a minute before the long TTL ends
      expect(await getClient(store, used.client_id)).toEqual(used)
      clock += 120 * 1000
      expect(await getClient(store, used.client_id)).toBeNull()
    })

    it("a failed exchange does not extend the registration", async () => {
      const client = await newClient(store)
      const { challenge } = pkcePair()
      const check = await checkAuthorizeRequest(store, authorizeParams(client, challenge), ORIGIN)
      if (!check.ok) throw new Error("bad request")
      const { code } = await approveAuthorization(store, { request: check.request, client, uid: UID, wallet: await createAgentWallet(UID), capMicro: 100_000, team: [] }, now())
      expect((await exchangeCode(store, { code, codeVerifier: pkcePair().verifier, redirectUri: REDIRECT, clientId: client.client_id }, ORIGIN, now())).ok).toBe(false)
      clock += (TTL.pendingClientSeconds + 1) * 1000
      expect(await getClient(store, client.client_id)).toBeNull()
    })

    it("allows https, loopback http and private-use schemes only", () => {
      expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true)
      expect(isAllowedRedirectUri("http://127.0.0.1:5555/cb")).toBe(true)
      expect(isAllowedRedirectUri("http://localhost/cb")).toBe(true)
      expect(isAllowedRedirectUri("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(true)
      expect(isAllowedRedirectUri("http://example.com/cb")).toBe(false)
      expect(isAllowedRedirectUri("javascript:alert(1)")).toBe(false)
      expect(isAllowedRedirectUri("data:text/html,hi")).toBe(false)
      expect(isAllowedRedirectUri("https://a.example/cb#frag")).toBe(false)
      expect(isAllowedRedirectUri("not a url")).toBe(false)
      expect(isAllowedRedirectUri(5)).toBe(false)
      expect(redirectHost("http://localhost:3333/cb")).toBe("http://localhost:3333")
      expect(redirectHost("cursor://anysphere.cursor-mcp/cb")).toBe("cursor://anysphere.cursor-mcp")
      expect(redirectHost("nope")).toBe("")
    })
  })

  describe("authorization request", () => {
    it("accepts a valid request and defaults scope and resource", async () => {
      const client = await newClient(store)
      const check = await checkAuthorizeRequest(store, authorizeParams(client, pkcePair().challenge), ORIGIN)
      expect(check.ok).toBe(true)
      if (!check.ok) return
      expect(check.request).toMatchObject({ clientId: client.client_id, redirectUri: REDIRECT, state: "st-1", scopes: ["agents:read", "agents:hire"], resource: `${ORIGIN}/api/mcp` })
    })

    it("never redirects before consent: every error is shown, even for a client that registered its own redirect", async () => {
      // Registration is open, so an attacker can register https://evil.example as its redirect
      // URI. No malformed request may make the server send a visitor there without a click.
      const attacker = await registerClient(store, { client_name: "Totally Claude", redirect_uris: ["https://evil.example/landing"] })
      if (!attacker.ok) throw new Error("registration failed")
      const client = await newClient(store)
      const { challenge } = pkcePair()
      expect(await checkAuthorizeRequest(store, new URLSearchParams({ client_id: "mcpc_" + "x".repeat(43) }), ORIGIN)).toMatchObject({ ok: false, redirect: null, error: "invalid_client" })
      expect(await checkAuthorizeRequest(store, authorizeParams(client, challenge, { redirect_uri: "http://localhost:1/other" }), ORIGIN)).toMatchObject({ ok: false, redirect: null })

      const cases: Array<[Record<string, string>, string]> = [
        [{ response_type: "token" }, "unsupported_response_type"],
        [{ response_type: "" }, "unsupported_response_type"],
        [{ code_challenge: "short" }, "invalid_request"],
        [{ code_challenge_method: "plain" }, "invalid_request"],
        [{ scope: "admin:all" }, "invalid_scope"],
        [{ resource: "https://other.example/api/mcp" }, "invalid_target"],
      ]
      for (const target of [client, attacker.client]) {
        for (const [extra, error] of cases) {
          const params = authorizeParams(target, challenge, { redirect_uri: target.redirect_uris[0], ...extra })
          const check = await checkAuthorizeRequest(store, params, ORIGIN)
          expect(check).toMatchObject({ ok: false, error, redirect: null })
          if (!check.ok) expect(check.description).not.toContain("evil.example")
        }
      }
    })

    it("narrows scopes to the ones that exist", async () => {
      const client = await newClient(store)
      const check = await checkAuthorizeRequest(store, authorizeParams(client, pkcePair().challenge, { scope: "agents:read unknown" }), ORIGIN)
      expect(check.ok && check.request.scopes).toEqual(["agents:read"])
    })
  })

  describe("code exchange", () => {
    async function approved(options: { scope?: string } = {}) {
      const client = await newClient(store)
      const { verifier, challenge } = pkcePair()
      const check = await checkAuthorizeRequest(store, authorizeParams(client, challenge, options.scope ? { scope: options.scope } : {}), ORIGIN)
      if (!check.ok) throw new Error("bad request")
      const wallet = await createAgentWallet(UID)
      const { code, grant } = await approveAuthorization(store, { request: check.request, client, uid: UID, wallet, capMicro: 100_000, team: [] }, now())
      return { client, verifier, code, grant, wallet }
    }

    it("issues tokens once, with a verified PKCE verifier", async () => {
      const { client, verifier, code, grant, wallet } = await approved()
      expect((await getGrant(store, grant.id))?.active).toBe(false)
      expect(JSON.stringify(await getGrant(store, grant.id))).not.toContain(Buffer.from(wallet.seed).toString("base64url"))

      const result = await exchangeCode(store, { code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: client.client_id }, ORIGIN, now())
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.body).toMatchObject({ token_type: "Bearer", expires_in: TTL.accessSeconds, scope: "agents:read agents:hire" })
      expect((await getGrant(store, grant.id))?.active).toBe(true)

      const auth = await authenticateAccessToken(store, result.body.access_token, ORIGIN, now())
      expect(auth.ok).toBe(true)
      if (!auth.ok) return
      expect(Array.from(openGrantSeed(auth.value) ?? [])).toEqual(Array.from(wallet.seed))
    })

    it("seals a seed only for a Solana devnet wallet", async () => {
      const client = await newClient(store)
      const check = await checkAuthorizeRequest(store, authorizeParams(client, pkcePair().challenge), ORIGIN)
      if (!check.ok) throw new Error("bad request")
      const wallet = await createAgentWallet(UID)
      const input = { request: check.request, client, uid: UID, wallet, capMicro: 100_000, team: [] }
      // Solana mainnet (and any other network) is refused: nothing is stored.
      await expect(approveAuthorization(store, { ...input, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, now())).rejects.toThrow(/devnet/)
      await expect(approveAuthorization(store, { ...input, network: "eip155:5042002" }, now())).rejects.toThrow(/devnet/)
      expect(await listGrants(store, { uid: UID })).toEqual([])
      // Devnet, explicit or by default, is accepted.
      expect((await approveAuthorization(store, { ...input, network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" }, now())).grant.address).toBe(wallet.address)
    })

    it("seals the person's OpenRouter key with the grant, opened only with a live token, deleted on revoke", async () => {
      const key = "sk-or-v1-person-key-oauth"
      const { tokens, grant } = await connectGrant(store, { now: now(), openrouterKey: key })
      expect(grant.openrouter).toBeDefined()
      expect(JSON.stringify(await getGrant(store, grant.id))).not.toContain(key)
      const auth = await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())
      if (!auth.ok) throw new Error("auth failed")
      expect(openGrantOpenRouterKey(auth.value)).toBe(key)
      expect((await listGrants(store, { uid: UID }))[0].ownModel).toBe(true)
      // Without the token's data key it does not open.
      expect(openGrantOpenRouterKey({ ...auth.value, dataKey: Buffer.alloc(32, 1) })).toBeNull()
      expect(await revokeGrant(store, grant.id, { uid: UID })).toBe(true)
      expect(await getGrant(store, grant.id)).toBeNull()

      // A grant made without an OpenRouter login has none.
      const plain = await connectGrant(store, { now: now() })
      const plainAuth = await authenticateAccessToken(store, plain.tokens.access_token, ORIGIN, now())
      if (!plainAuth.ok) throw new Error("auth failed")
      expect(plain.grant.openrouter).toBeUndefined()
      expect(openGrantOpenRouterKey(plainAuth.value)).toBeNull()
      expect((await listGrants(store, { uid: UID }))[0].ownModel).toBe(false)
    })

    it("is single use: a second redemption fails and revokes the grant", async () => {
      const { client, verifier, code, grant } = await approved()
      const first = await exchangeCode(store, { code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: client.client_id }, ORIGIN, now())
      expect(first.ok).toBe(true)
      const second = await exchangeCode(store, { code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: client.client_id }, ORIGIN, now())
      expect(second).toMatchObject({ ok: false, error: "invalid_grant" })
      expect(await getGrant(store, grant.id)).toBeNull()
      if (first.ok) expect((await authenticateAccessToken(store, first.body.access_token, ORIGIN, now())).ok).toBe(false)
    })

    it("rejects a wrong verifier, client, redirect, resource or an expired code", async () => {
      const a = await approved()
      expect(await exchangeCode(store, { code: a.code, codeVerifier: pkcePair().verifier, redirectUri: REDIRECT, clientId: a.client.client_id }, ORIGIN, now())).toMatchObject({ ok: false, error_description: "PKCE verification failed." })
      const b = await approved()
      expect(await exchangeCode(store, { code: b.code, codeVerifier: b.verifier, redirectUri: REDIRECT, clientId: a.client.client_id }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_grant" })
      const c = await approved()
      expect(await exchangeCode(store, { code: c.code, codeVerifier: c.verifier, redirectUri: "http://localhost:1/x", clientId: c.client.client_id }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_grant" })
      const d = await approved()
      expect(await exchangeCode(store, { code: d.code, codeVerifier: d.verifier, redirectUri: REDIRECT, clientId: d.client.client_id, resource: "https://x.example/api/mcp" }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_target" })
      const e = await approved()
      clock += (TTL.codeSeconds + 1) * 1000
      expect(await exchangeCode(store, { code: e.code, codeVerifier: e.verifier, redirectUri: REDIRECT, clientId: e.client.client_id }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_grant" })
      expect(await exchangeCode(store, { code: "nope", codeVerifier: "x", redirectUri: REDIRECT, clientId: "c" }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_grant" })
    })

    it("an abandoned approval disappears with its code", async () => {
      const { grant } = await approved()
      clock += (TTL.codeSeconds + 61) * 1000
      expect(await getGrant(store, grant.id)).toBeNull()
    })
  })

  describe("access and refresh tokens", () => {
    it("access tokens expire", async () => {
      const { tokens } = await connectGrant(store, { now: now() })
      expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(true)
      clock += (TTL.accessSeconds + 1) * 1000
      expect(await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_token" })
    })

    it("rejects missing, malformed, foreign-resource and refresh tokens as access tokens", async () => {
      const { tokens } = await connectGrant(store, { now: now() })
      expect((await authenticateAccessToken(store, null, ORIGIN, now())).ok).toBe(false)
      expect((await authenticateAccessToken(store, "acma_bad", ORIGIN, now())).ok).toBe(false)
      expect((await authenticateAccessToken(store, tokens.refresh_token, ORIGIN, now())).ok).toBe(false)
      expect((await authenticateAccessToken(store, tokens.access_token, "https://other.example", now())).ok).toBe(false)
    })

    it("refresh rotates both tokens and keeps the wallet usable", async () => {
      const { client, tokens, wallet } = await connectGrant(store, { now: now() })
      clock += 2 * 60 * 60 * 1000 // the access token has expired by now
      const refreshed = await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
      expect(refreshed.ok).toBe(true)
      if (!refreshed.ok) return
      expect(refreshed.body.refresh_token).not.toBe(tokens.refresh_token)
      const auth = await authenticateAccessToken(store, refreshed.body.access_token, ORIGIN, now())
      expect(auth.ok && Array.from(openGrantSeed(auth.value) ?? [])).toEqual(Array.from(wallet.seed))
    })

    it("a reused refresh token revokes the whole grant", async () => {
      const { client, tokens, grant } = await connectGrant(store, { now: now() })
      const refreshed = await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
      expect(refreshed.ok).toBe(true)
      const replay = await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
      expect(replay).toMatchObject({ ok: false, error: "invalid_grant" })
      expect(await getGrant(store, grant.id)).toBeNull()
      if (refreshed.ok) expect((await authenticateAccessToken(store, refreshed.body.access_token, ORIGIN, now())).ok).toBe(false)
    })

    it("refresh checks the client and cannot widen scopes, but can narrow them", async () => {
      const a = await connectGrant(store, { now: now(), scope: "agents:read" })
      expect(await refreshTokens(store, { refreshToken: a.tokens.refresh_token, clientId: "mcpc_other" }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_grant" })
      const b = await connectGrant(store, { now: now(), scope: "agents:read" })
      expect(await refreshTokens(store, { refreshToken: b.tokens.refresh_token, clientId: b.client.client_id, scope: "agents:read agents:hire" }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_scope" })
      const c = await connectGrant(store, { now: now() })
      const narrowed = await refreshTokens(store, { refreshToken: c.tokens.refresh_token, clientId: c.client.client_id, scope: "agents:read" }, ORIGIN, now())
      expect(narrowed.ok && narrowed.body.scope).toBe("agents:read")
      expect(await refreshTokens(store, { refreshToken: "x", clientId: c.client.client_id }, ORIGIN, now())).toMatchObject({ ok: false })
    })

    it("refresh checks the resource (RFC 8707) before using up the token", async () => {
      const { client, tokens } = await connectGrant(store, { now: now() })
      const input = { refreshToken: tokens.refresh_token, clientId: client.client_id }
      for (const resource of ["https://other.example/api/mcp", `${ORIGIN}/api/mcp/public`, ""]) {
        expect(await refreshTokens(store, { ...input, resource }, ORIGIN, now())).toMatchObject({ ok: false, status: 400, error: "invalid_target" })
      }
      // The same token still works: with this server's own resource (trailing slash ignored), or none.
      const refreshed = await refreshTokens(store, { ...input, resource: `${ORIGIN}/api/mcp/` }, ORIGIN, now())
      expect(refreshed.ok).toBe(true)
      if (!refreshed.ok) return
      expect((await authenticateAccessToken(store, refreshed.body.access_token, ORIGIN, now())).ok).toBe(true)
      expect((await refreshTokens(store, { refreshToken: refreshed.body.refresh_token, clientId: client.client_id }, ORIGIN, now())).ok).toBe(true)
    })

    it("refresh tokens expire", async () => {
      const { client, tokens } = await connectGrant(store, { now: now() })
      clock += (TTL.refreshSeconds + 1) * 1000
      expect(await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())).toMatchObject({ ok: false, error: "invalid_grant" })
    })
  })

  describe("revocation", () => {
    it("revoking an access token ends only that token", async () => {
      const { client, tokens } = await connectGrant(store, { now: now() })
      await revokeToken(store, tokens.access_token)
      expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(false)
      expect((await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())).ok).toBe(true)
      await revokeToken(store, "whatever") // unknown tokens are ignored
    })

    it("revoking a refresh token ends the grant and deletes the wallet copy", async () => {
      const { tokens, grant } = await connectGrant(store, { now: now() })
      await revokeToken(store, tokens.refresh_token)
      expect(await getGrant(store, grant.id)).toBeNull()
      expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(false)
    })

    it("the browser lists and revokes only its own grants", async () => {
      const mine = await connectGrant(store, { now: now() })
      await connectGrant(store, { now: now(), uid: "b".repeat(32) })
      const list = await listGrants(store, { uid: UID })
      expect(list).toHaveLength(1)
      expect(list[0]).toMatchObject({ id: mine.grant.id, clientName: "Claude Code", redirectHost: "http://localhost:33418", capMicro: 100_000 })
      expect(await revokeGrant(store, mine.grant.id, { uid: "b".repeat(32) })).toBe(false)
      expect(await revokeGrant(store, mine.grant.id, { uid: UID })).toBe(true)
      expect(await listGrants(store, { uid: UID })).toEqual([])
      expect((await authenticateAccessToken(store, mine.tokens.access_token, ORIGIN, now())).ok).toBe(false)
      expect(await revokeGrant(store, "nope")).toBe(false)
    })

    it("keeps at most a few connections per browser, revoking the oldest", async () => {
      const first = await connectGrant(store, { now: now() })
      for (let i = 0; i < MAX_GRANTS_PER_BROWSER; i++) {
        clock += 1000 // the index is a set: age comes from each grant's createdAt
        await connectGrant(store, { now: now() })
      }
      const list = await listGrants(store, { uid: UID })
      expect(list).toHaveLength(MAX_GRANTS_PER_BROWSER)
      expect(list.some((grant) => grant.id === first.grant.id)).toBe(false)
      expect((await authenticateAccessToken(store, first.tokens.access_token, ORIGIN, now())).ok).toBe(false)
      // The evicted grant stays revoked even if its client refreshes right then.
      expect((await refreshTokens(store, { refreshToken: first.tokens.refresh_token, clientId: first.client.client_id }, ORIGIN, now())).ok).toBe(false)
      expect(await store.get(`mcp:grant:${first.grant.id}`)).toBeNull()
    })
  })

  describe("per-browser grant index", () => {
    const setKey = indexKey({ kind: "browser", id: UID })
    const legacyKey = `mcp:grants:${UID}`

    /** Approves a client at the current clock without exchanging the code yet. */
    async function approveOnly() {
      const client = await newClient(store)
      const { verifier, challenge } = pkcePair()
      const check = await checkAuthorizeRequest(store, authorizeParams(client, challenge), ORIGIN)
      if (!check.ok) throw new Error("bad request")
      const { code, grant } = await approveAuthorization(store, { request: check.request, client, uid: UID, wallet: await createAgentWallet(UID), capMicro: 100_000, team: [] }, now())
      return { grant, exchange: () => exchangeCode(store, { code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: client.client_id }, ORIGIN, now()) }
    }

    /** Rewrites the browser's index the way 54eb3b7 stored it: a JSON array under mcp:grants:<uid>. */
    async function toLegacy(ids: string[]) {
      for (const id of ids) await store.srem(setKey, id)
      await store.set(legacyKey, JSON.stringify(ids), TTL.grantSeconds * 3)
    }

    it("keys the set by owner kind, apart from the legacy JSON key", () => {
      expect(setKey).toBe(`mcp:grantset:browser:${UID}`)
      expect(indexKey({ kind: "google", id: "tag" })).toBe("mcp:grantset:google:tag")
      expect(setKey).not.toBe(legacyKey)
    })

    it("lists every grant when many codes are exchanged at the same moment", async () => {
      const pending = []
      for (let i = 0; i < MAX_GRANTS_PER_BROWSER; i++) pending.push(await approveOnly())
      const results = await Promise.all(pending.map((item) => item.exchange()))
      expect(results.every((result) => result.ok)).toBe(true)
      const listed = (await listGrants(store, { uid: UID })).map((grant) => grant.id).sort()
      expect(listed).toEqual(pending.map((item) => item.grant.id).sort())
      expect((await store.smembers(setKey)).sort()).toEqual(listed)
    })

    const legacyIds = async () => JSON.parse((await store.get(legacyKey)) ?? "null") as string[] | null

    it("still lists grants indexed by the old JSON array, and never deletes it (a rollback reads only that)", async () => {
      const a = await connectGrant(store, { now: now() })
      const b = await connectGrant(store, { now: now() })
      const c = await connectGrant(store, { now: now() })
      // a and b only in the legacy array, c in the set, b in both.
      await toLegacy([a.grant.id, b.grant.id, "not-a-grant-id"])
      await store.sadd(setKey, b.grant.id, 60)
      const listed = await listGrants(store, { uid: UID })
      expect(listed.map((grant) => grant.id).sort()).toEqual([a.grant.id, b.grant.id, c.grant.id].sort())
      // Listing leaves the legacy array as it was.
      expect(await legacyIds()).toEqual([a.grant.id, b.grant.id, "not-a-grant-id"])
      // Old grants keep working, and are revocable.
      expect((await authenticateAccessToken(store, a.tokens.access_token, ORIGIN, now())).ok).toBe(true)
      expect(await revokeGrant(store, a.grant.id, { uid: UID })).toBe(true)
      expect((await authenticateAccessToken(store, a.tokens.access_token, ORIGIN, now())).ok).toBe(false)
      // A corrupt legacy value lists nothing extra.
      await store.set(legacyKey, "{nope", 60)
      expect(await listGrants(store, { uid: UID })).toHaveLength(2)
    })

    it("mirrors new grants into the legacy array, so a rollback to 54eb3b7 lists and revokes them", async () => {
      const a = await connectGrant(store, { now: now() })
      const b = await connectGrant(store, { now: now() })
      expect(await legacyIds()).toEqual([a.grant.id, b.grant.id])
      expect(await revokeGrant(store, a.grant.id, { uid: UID })).toBe(true)
      expect(await legacyIds()).toEqual([b.grant.id])
    })

    it("revoking takes the grant out of both the set and the legacy array", async () => {
      const old = await connectGrant(store, { now: now() })
      const kept = await connectGrant(store, { now: now() })
      const fresh = await connectGrant(store, { now: now() })
      await toLegacy([old.grant.id, kept.grant.id])
      expect(await revokeGrant(store, old.grant.id, { uid: UID })).toBe(true)
      expect(await revokeGrant(store, fresh.grant.id, { uid: UID })).toBe(true)
      expect(await legacyIds()).toEqual([kept.grant.id])
      // kept is listed only through the legacy array, which this build no longer moves into the set.
      expect(await store.smembers(setKey)).toEqual([])
      expect((await listGrants(store, { uid: UID })).map((grant) => grant.id)).toEqual([kept.grant.id])
      expect((await authenticateAccessToken(store, old.tokens.access_token, ORIGIN, now())).ok).toBe(false)
    })

    it("counts legacy grants towards the limit and evicts by createdAt, never the grant being added", async () => {
      // The oldest approval is exchanged last: it is the one being added, so it stays.
      const latecomer = await approveOnly()
      const others = []
      for (let i = 0; i < MAX_GRANTS_PER_BROWSER; i++) {
        clock += 1000
        others.push(await connectGrant(store, { now: now() }))
      }
      // Half of them sit in the legacy array, in reverse age, so order cannot come from there.
      await toLegacy(others.slice(0, 5).map((item) => item.grant.id).reverse())
      expect((await latecomer.exchange()).ok).toBe(true)
      const listed = (await listGrants(store, { uid: UID })).map((grant) => grant.id)
      expect(listed).toHaveLength(MAX_GRANTS_PER_BROWSER)
      expect(listed[0]).toBe(latecomer.grant.id)
      expect(listed).not.toContain(others[0].grant.id)
      expect(await store.get(`mcp:grant:${others[0].grant.id}`)).toBeNull()
      expect(await store.get(`mcp:grant-revoked:${others[0].grant.id}`)).toBe("1")
      expect(await store.smembers(setKey)).not.toContain(others[0].grant.id)
      // The legacy mirror drops the evicted grant and lists the new one.
      const legacy = await legacyIds()
      expect(legacy).not.toContain(others[0].grant.id)
      expect(legacy).toContain(latecomer.grant.id)
      expect(legacy?.length).toBeLessThanOrEqual(MAX_GRANTS_PER_BROWSER)
    })

    it("a grant kept alive by refreshes never outlives its index entry", async () => {
      const ana = { kind: "google" as const, tag: "a1".repeat(10) }
      process.env.SOLANA_SERVER_SECRET = "mcp-oauth-owner-secret"
      const { client, grant, tokens } = await connectGrant(store, { now: now(), owner: ana })
      let refreshToken = tokens.refresh_token
      let accessToken = tokens.access_token
      // Refreshed every 20 days until day 100: past the 90 days the index lived from the add.
      for (let day = 20; day <= 100; day += 20) {
        clock += 20 * 24 * 60 * 60 * 1000
        const next = await refreshTokens(store, { refreshToken, clientId: client.client_id }, ORIGIN, now())
        if (!next.ok) throw new Error(`refresh failed on day ${day}`)
        refreshToken = next.body.refresh_token
        accessToken = next.body.access_token
      }
      expect((await authenticateAccessToken(store, accessToken, ORIGIN, now())).ok).toBe(true)
      // The legacy mirror expired on its own; the sets were refreshed with the grant.
      expect(await store.get(legacyKey)).toBeNull()
      expect((await listGrants(store, { uid: UID })).map((item) => item.id)).toEqual([grant.id])
      expect((await listGrants(store, { uid: null, googleTag: ana.tag })).map((item) => item.id)).toEqual([grant.id])
      expect(await revokeGrant(store, grant.id, { uid: UID })).toBe(true)
    })

    it("drops ids whose grant is gone before evicting a live one", async () => {
      const live = []
      for (let i = 0; i < MAX_GRANTS_PER_BROWSER - 1; i++) {
        clock += 1000
        live.push(await connectGrant(store, { now: now() }))
      }
      const expired = "f".repeat(32)
      await store.sadd(setKey, expired, 60)
      await store.sadd(setKey, "junk", 60)
      clock += 1000
      const last = await connectGrant(store, { now: now() })
      const listed = (await listGrants(store, { uid: UID })).map((grant) => grant.id)
      expect(listed).toEqual([...live, last].map((item) => item.grant.id))
      expect((await store.smembers(setKey)).sort()).toEqual(listed.slice().sort())
    })
  })

  describe("grants owned by a Google account", () => {
    const OTHER_UID = "b".repeat(32)
    const ANA = "a1".repeat(10)
    const BOB = "b2".repeat(10)
    const anaOwner = { kind: "google" as const, tag: ANA }
    const browserSetKey = (uid: string) => indexKey({ kind: "browser", id: uid })
    const googleSetKey = (tag: string) => indexKey({ kind: "google", id: tag })

    beforeEach(() => {
      process.env.SOLANA_SERVER_SECRET = "mcp-oauth-owner-secret"
    })

    it("stores the owner resolved at consent: the Google account, or the browser", async () => {
      const signedIn = await connectGrant(store, { now: now(), owner: anaOwner })
      expect(signedIn.grant.owner).toEqual(anaOwner)
      expect((await getGrant(store, signedIn.grant.id))?.owner).toEqual(anaOwner)
      // The wallet and the per-browser spend stay with the approving browser.
      expect(signedIn.grant.uid).toBe(UID)

      const browser = browserOwner(UID)
      const anonymous = await connectGrant(store, { now: now(), owner: browser })
      expect(anonymous.grant.owner).toEqual({ kind: "browser", tag: browser?.tag })

      // Anything that is not an owner tag (an email, say) is never stored.
      const bad = await connectGrant(store, { now: now(), owner: { kind: "google", tag: "ana@example.com" } })
      expect(bad.grant.owner).toBeUndefined()
      expect(JSON.stringify(await store.get(`mcp:grant:${bad.grant.id}`))).not.toContain("ana@example.com")
      expect((await connectGrant(store, { now: now() })).grant.owner).toBeUndefined()
    })

    it("grantOwner uses the stored owner, and falls back to the browser for older grants", async () => {
      expect(grantOwner({ uid: UID, owner: anaOwner })).toEqual(anaOwner)
      expect(grantOwner({ uid: UID })).toEqual(browserOwner(UID))
      expect(grantOwner({ uid: UID, owner: { kind: "google", tag: "nope" } })).toEqual(browserOwner(UID))
      delete process.env.SOLANA_SERVER_SECRET
      expect(grantOwner({ uid: UID })).toBeNull()
      expect(grantOwner({ uid: UID, owner: anaOwner })).toEqual(anaOwner)
    })

    it("indexes a Google-owned grant under the browser and the account", async () => {
      const owned = await connectGrant(store, { now: now(), owner: anaOwner })
      const local = await connectGrant(store, { now: now(), owner: browserOwner(UID) })
      expect((await store.smembers(browserSetKey(UID))).sort()).toEqual([owned.grant.id, local.grant.id].sort())
      expect(await store.smembers(googleSetKey(ANA))).toEqual([owned.grant.id])
    })

    it("a second browser signed into the same account lists the account's grants, deduped", async () => {
      const owned = await connectGrant(store, { now: now(), owner: anaOwner })
      clock += 1000
      const local = await connectGrant(store, { now: now(), owner: browserOwner(UID) })
      clock += 1000
      const fromOther = await connectGrant(store, { now: now(), uid: OTHER_UID, owner: anaOwner })

      // The first browser, signed in: its own two plus the account's one from the other browser.
      const first = await listGrants(store, { uid: UID, googleTag: ANA })
      expect(first.map((grant) => [grant.id, grant.google, grant.thisBrowser])).toEqual([
        [owned.grant.id, true, true],
        [local.grant.id, false, true],
        [fromOther.grant.id, true, false],
      ])
      // The second browser, signed in: the account's two, never the first browser's local one.
      const second = await listGrants(store, { uid: OTHER_UID, googleTag: ANA })
      expect(second.map((grant) => [grant.id, grant.thisBrowser])).toEqual([[owned.grant.id, false], [fromOther.grant.id, true]])
      // A browser with no id yet, signed in, still sees the account's grants.
      expect((await listGrants(store, { uid: null, googleTag: ANA })).map((grant) => grant.id)).toEqual([owned.grant.id, fromOther.grant.id])
      // Signed out, the second browser sees only what it approved; another account sees nothing.
      expect((await listGrants(store, { uid: OTHER_UID })).map((grant) => grant.id)).toEqual([fromOther.grant.id])
      expect(await listGrants(store, { uid: "c".repeat(32), googleTag: BOB })).toEqual([])
      expect(await listGrants(store, { uid: null })).toEqual([])
    })

    it("revoke: same browser or same account may, another account or an anonymous other browser may not", async () => {
      const grant = async () => (await connectGrant(store, { now: now(), owner: anaOwner })).grant
      const refused = await grant()
      expect(await revokeGrant(store, refused.id, { uid: OTHER_UID })).toBe(false)
      expect(await revokeGrant(store, refused.id, { uid: OTHER_UID, googleTag: BOB })).toBe(false)
      expect(await revokeGrant(store, refused.id, { uid: null, googleTag: null })).toBe(false)
      expect(await getGrant(store, refused.id)).not.toBeNull()

      const sameBrowser = await grant()
      expect(await revokeGrant(store, sameBrowser.id, { uid: UID })).toBe(true)

      const sameAccount = await grant()
      expect(await revokeGrant(store, sameAccount.id, { uid: OTHER_UID, googleTag: ANA })).toBe(true)
      expect(await getGrant(store, sameAccount.id)).toBeNull()

      // Revoking takes the id out of every index it was in.
      for (const id of [sameBrowser.id, sameAccount.id]) {
        expect(await store.smembers(browserSetKey(UID))).not.toContain(id)
        expect(await store.smembers(googleSetKey(ANA))).not.toContain(id)
      }
      expect(await store.smembers(googleSetKey(ANA))).toEqual([refused.id])

      // A grant only this browser owns is not the account's to revoke from elsewhere.
      const local = await connectGrant(store, { now: now(), owner: browserOwner(UID) })
      expect(await revokeGrant(store, local.grant.id, { uid: OTHER_UID, googleTag: ANA })).toBe(false)
      expect(await revokeGrant(store, local.grant.id, { uid: UID, googleTag: BOB })).toBe(true)
    })

    it("labels a grant as the viewer's account only when it is that account's", async () => {
      const owned = await connectGrant(store, { now: now(), owner: anaOwner })
      const label = async (viewer: { uid: string | null; googleTag?: string | null }) =>
        (await listGrants(store, viewer)).map((grant) => [grant.id, grant.google, grant.otherAccount, grant.thisBrowser])
      expect(await label({ uid: UID, googleTag: ANA })).toEqual([[owned.grant.id, true, false, true]])
      // Same browser, signed out or signed into another account: listed, but not as "your account".
      expect(await label({ uid: UID })).toEqual([[owned.grant.id, false, true, true]])
      expect(await label({ uid: UID, googleTag: BOB })).toEqual([[owned.grant.id, false, true, true]])
      const local = await connectGrant(store, { now: now(), owner: browserOwner(UID) })
      expect((await label({ uid: UID, googleTag: BOB })).find(([id]) => id === local.grant.id)).toEqual([local.grant.id, false, false, true])
    })

    it("old grants without an owner keep being listed and revocable by their browser", async () => {
      const old = await connectGrant(store, { now: now() })
      expect(old.grant.owner).toBeUndefined()
      expect((await listGrants(store, { uid: UID, googleTag: ANA })).map((grant) => [grant.id, grant.google, grant.otherAccount])).toEqual([[old.grant.id, false, false]])
      expect(await revokeGrant(store, old.grant.id, { uid: OTHER_UID, googleTag: ANA })).toBe(false)
      expect(await revokeGrant(store, old.grant.id, { uid: UID, googleTag: ANA })).toBe(true)
    })
  })

  describe("OpenRouter handed to a grant after consent", () => {
    const OTHER_UID = "b".repeat(32)
    const ANA = "a1".repeat(10)
    const LATER = "sk-or-v1-connected-after-consent"
    const pendingKey = (id: string) => `mcp:grant-or-pending:${id}`

    beforeEach(() => {
      process.env.SOLANA_SERVER_SECRET = "mcp-oauth-owner-secret"
    })

    it("is stored, sealed, only for a live grant its owner hands it to", async () => {
      const { grant } = await connectGrant(store, { now: now() })
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: OTHER_UID }, LATER, now())).toBe(false)
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: OTHER_UID, googleTag: ANA }, LATER, now())).toBe(false)
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: null }, LATER, now())).toBe(false)
      expect(await store.get(pendingKey(grant.id))).toBeNull()
      expect(await setPendingOpenRouterKey(store, "f".repeat(32), { uid: UID }, LATER, now())).toBe(false)
      expect(await setPendingOpenRouterKey(store, "nope", { uid: UID }, LATER, now())).toBe(false)
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, "short", now())).toBe(false)

      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(true)
      const raw = await store.get(pendingKey(grant.id))
      expect(raw).not.toBeNull()
      expect(raw).not.toContain(LATER)
      expect((await listGrants(store, { uid: UID }))[0]).toMatchObject({ ownModel: false, pendingOwnModel: true })
      // It waits at most TTL.pendingOpenRouterSeconds.
      clock += (TTL.pendingOpenRouterSeconds + 1) * 1000
      expect(await store.get(pendingKey(grant.id))).toBeNull()
    })

    it("a grant's Google owner can hand it over from another browser; an old grant from its browser", async () => {
      const owned = await connectGrant(store, { now: now(), owner: { kind: "google", tag: ANA } })
      expect(await setPendingOpenRouterKey(store, owned.grant.id, { uid: OTHER_UID, googleTag: ANA }, LATER, now())).toBe(true)
      const old = await connectGrant(store, { now: now() })
      expect(old.grant.owner).toBeUndefined()
      expect(await setPendingOpenRouterKey(store, old.grant.id, { uid: UID }, LATER, now())).toBe(true)
    })

    it("is not accepted for a grant whose code was never exchanged", async () => {
      const client = await newClient(store)
      const check = await checkAuthorizeRequest(store, authorizeParams(client, pkcePair().challenge), ORIGIN)
      if (!check.ok) throw new Error("bad request")
      const { grant } = await approveAuthorization(store, { request: check.request, client, uid: UID, wallet: await createAgentWallet(UID), capMicro: 100_000, team: [] }, now())
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(false)
    })

    it("the client's next request moves it into the grant, then the pending record is gone", async () => {
      const { tokens, grant } = await connectGrant(store, { now: now() })
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(true)
      const auth = await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())
      if (!auth.ok) throw new Error("auth failed")
      // This same request already hires with it.
      expect(openGrantOpenRouterKey(auth.value)).toBe(LATER)
      expect(await store.get(pendingKey(grant.id))).toBeNull()
      const stored = await store.get(`mcp:grant:${grant.id}`)
      expect(JSON.parse(stored as string).openrouter).toMatchObject({ iv: expect.any(String), tag: expect.any(String), ct: expect.any(String) })
      expect(stored).not.toContain(LATER)
      expect((await listGrants(store, { uid: UID }))[0]).toMatchObject({ ownModel: true, pendingOwnModel: false })
      // Later requests read it from the grant.
      const again = await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())
      if (!again.ok) throw new Error("auth failed")
      expect(openGrantOpenRouterKey(again.value)).toBe(LATER)
    })

    it("replaces the key of a grant that already has one", async () => {
      const { tokens, grant } = await connectGrant(store, { now: now(), openrouterKey: "sk-or-v1-first-login-key" })
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(true)
      expect((await listGrants(store, { uid: UID }))[0]).toMatchObject({ ownModel: true, pendingOwnModel: true })
      const auth = await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())
      if (!auth.ok) throw new Error("auth failed")
      expect(openGrantOpenRouterKey(auth.value)).toBe(LATER)
      const again = await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())
      expect(again.ok && openGrantOpenRouterKey(again.value)).toBe(LATER)
    })

    it("a failure to move it never fails the request: the key keeps waiting", async () => {
      const { tokens, grant } = await connectGrant(store, { now: now() })
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(true)
      const failingWrites: KvStore = { ...store, set: async () => { throw new Error("down") } }
      const auth = await authenticateAccessToken(failingWrites, tokens.access_token, ORIGIN, now())
      expect(auth.ok).toBe(true)
      if (auth.ok) expect(openGrantOpenRouterKey(auth.value)).toBeNull()
      expect(await store.get(pendingKey(grant.id))).not.toBeNull()
      // A record that does not open (say, the server secret changed) is dropped, the request served.
      await store.set(pendingKey(grant.id), JSON.stringify({ v: 1, sealed: { iv: "AAAAAAAAAAAAAAAA", tag: "AAAAAAAAAAAAAAAAAAAAAA", ct: "AAAA" }, createdAt: now().toISOString() }), 60)
      expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(true)
      expect(await store.get(pendingKey(grant.id))).toBeNull()
    })

    it("revoking the grant deletes it, and a revoked grant takes none", async () => {
      const { tokens, grant } = await connectGrant(store, { now: now() })
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(true)
      expect(await revokeGrant(store, grant.id, { uid: UID })).toBe(true)
      expect(await store.get(pendingKey(grant.id))).toBeNull()
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, LATER, now())).toBe(false)
      expect(await store.get(pendingKey(grant.id))).toBeNull()
      expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(false)
      expect(await store.get(`mcp:grant:${grant.id}`)).toBeNull()
    })
  })

  describe("revocation racing a refresh or an exchange", () => {
    type Hook = { op: "get" | "set"; key: string; when: "before" | "after"; run: () => Promise<unknown> }
    /** The same store, except that one read or write of `key` also runs `run` right before or after it. */
    function racing(inner: KvStore, hook: Hook): KvStore {
      let fired = false
      const fire = async (op: Hook["op"], key: string, when: Hook["when"]) => {
        if (fired || op !== hook.op || key !== hook.key || when !== hook.when) return
        fired = true
        await hook.run()
      }
      return {
        async get(key) {
          await fire("get", key, "before")
          const value = await inner.get(key)
          await fire("get", key, "after")
          return value
        },
        async set(key, value, ttl, options) {
          await fire("set", key, "before")
          const result = await inner.set(key, value, ttl, options)
          await fire("set", key, "after")
          return result
        },
        del: (key) => inner.del(key),
        incr: (key, ttl) => inner.incr(key, ttl),
        decr: (key) => inner.decr(key),
        sadd: (key, member, ttl) => inner.sadd(key, member, ttl),
        srem: (key, member) => inner.srem(key, member),
        smembers: (key) => inner.smembers(key),
      }
    }

    // Every interleaving of the person's "Desconectar" with a refresh already in flight: right
    // after the refresh read the grant, after it checked the tombstone, just before its write
    // (tombstone and delete both land first), and just after its write.
    const windows: Array<{ name: string; hook: (id: string) => Omit<Hook, "run"> }> = [
      { name: "after the grant is read", hook: (id) => ({ op: "get", key: `mcp:grant:${id}`, when: "after" }) },
      { name: "after the tombstone check", hook: (id) => ({ op: "get", key: `mcp:grant-revoked:${id}`, when: "after" }) },
      { name: "just before the grant is written back", hook: (id) => ({ op: "set", key: `mcp:grant:${id}`, when: "before" }) },
      { name: "just after the grant is written back", hook: (id) => ({ op: "set", key: `mcp:grant:${id}`, when: "after" }) },
    ]

    for (const window of windows) {
      it(`a revoke ${window.name} sticks: the sealed seed and OpenRouter key are gone`, async () => {
        const key = "sk-or-v1-abcdefghijklmnop"
        const { client, tokens, grant } = await connectGrant(store, { now: now(), openrouterKey: key })
        let revoked: boolean | null = null
        const raced = racing(store, { ...window.hook(grant.id), run: async () => { revoked = await revokeGrant(store, grant.id, { uid: UID }) } })
        const result = await refreshTokens(raced, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
        expect(revoked).toBe(true)
        expect(result).toMatchObject({ ok: false, error: "invalid_grant" })
        expect(await store.get(`mcp:grant:${grant.id}`)).toBeNull()
        expect(await getGrant(store, grant.id)).toBeNull()
        expect(await listGrants(store, { uid: UID })).toEqual([])
        expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(false)
      })
    }

    // A pending OpenRouter key being moved into the grant while the person presses Desconectar:
    // right after the pending record is read, just before the grant is written back, just after.
    const absorbWindows: Array<{ name: string; hook: (id: string) => Omit<Hook, "run"> }> = [
      { name: "after the pending key is read", hook: (id) => ({ op: "get", key: `mcp:grant-or-pending:${id}`, when: "after" }) },
      { name: "just before the grant takes the key", hook: (id) => ({ op: "set", key: `mcp:grant:${id}`, when: "before" }) },
      { name: "just after the grant takes the key", hook: (id) => ({ op: "set", key: `mcp:grant:${id}`, when: "after" }) },
    ]

    for (const window of absorbWindows) {
      it(`a revoke ${window.name} sticks: the grant never comes back with the handed key`, async () => {
        const { tokens, grant } = await connectGrant(store, { now: now() })
        expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, "sk-or-v1-handed-later-key", now())).toBe(true)
        let revoked: boolean | null = null
        const raced = racing(store, { ...window.hook(grant.id), run: async () => { revoked = await revokeGrant(store, grant.id, { uid: UID }) } })
        const auth = await authenticateAccessToken(raced, tokens.access_token, ORIGIN, now())
        expect(revoked).toBe(true)
        expect(auth.ok).toBe(false)
        expect(await store.get(`mcp:grant:${grant.id}`)).toBeNull()
        expect(await store.get(`mcp:grant-or-pending:${grant.id}`)).toBeNull()
        expect(await getGrant(store, grant.id)).toBeNull()
        expect(await listGrants(store, { uid: UID })).toEqual([])
      })
    }

    // A refresh in flight while a request on the old access token moves a handed key into the grant:
    // the absorb lands after the refresh read the grant, after it read the pending record, or just
    // before it writes the grant back. Whichever write lands last, the key is never lost.
    const refreshWindows: Array<{ name: string; hook: (id: string) => Omit<Hook, "run"> }> = [
      { name: "after the refresh read the grant", hook: (id) => ({ op: "get", key: `mcp:grant:${id}`, when: "after" }) },
      { name: "after the refresh read the pending key", hook: (id) => ({ op: "get", key: `mcp:grant-or-pending:${id}`, when: "after" }) },
      { name: "just before the refresh writes the grant", hook: (id) => ({ op: "set", key: `mcp:grant:${id}`, when: "before" }) },
    ]

    for (const window of refreshWindows) {
      for (const first of [null, "sk-or-v1-first-login-key"]) {
        it(`an absorb ${window.name} keeps the handed key${first ? " (replacing an older one)" : ""}`, async () => {
          const handed = "sk-or-v1-handed-later-key"
          const { client, tokens, grant } = await connectGrant(store, { now: now(), openrouterKey: first })
          expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, handed, now())).toBe(true)
          let absorbed: string | null = null
          const raced = racing(store, {
            ...window.hook(grant.id),
            run: async () => {
              const auth = await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())
              absorbed = auth.ok ? openGrantOpenRouterKey(auth.value) : null
            },
          })
          const refreshed = await refreshTokens(raced, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
          if (!refreshed.ok) throw new Error("refresh failed")
          expect(absorbed).toBe(handed)
          expect(await store.get(`mcp:grant-or-pending:${grant.id}`)).toBeNull()
          const auth = await authenticateAccessToken(store, refreshed.body.access_token, ORIGIN, now())
          expect(auth.ok && openGrantOpenRouterKey(auth.value)).toBe(handed)
          expect((await listGrants(store, { uid: UID }))[0]).toMatchObject({ ownModel: true, pendingOwnModel: false })
        })
      }
    }

    it("a refresh takes a key waiting for the grant, so the client's next token already has it", async () => {
      const { client, tokens, grant } = await connectGrant(store, { now: now() })
      expect(await setPendingOpenRouterKey(store, grant.id, { uid: UID }, "sk-or-v1-handed-later-key", now())).toBe(true)
      const refreshed = await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
      if (!refreshed.ok) throw new Error("refresh failed")
      expect(await store.get(`mcp:grant-or-pending:${grant.id}`)).toBeNull()
      const auth = await authenticateAccessToken(store, refreshed.body.access_token, ORIGIN, now())
      expect(auth.ok && openGrantOpenRouterKey(auth.value)).toBe("sk-or-v1-handed-later-key")
    })

    it("a pending key written as the grant is revoked is deleted again", async () => {
      const { grant } = await connectGrant(store, { now: now() })
      // The revoke lands between the hand-off's ownership check and its write.
      const raced = racing(store, { op: "set", key: `mcp:grant-or-pending:${grant.id}`, when: "before", run: () => revokeGrant(store, grant.id, { uid: UID }) })
      expect(await setPendingOpenRouterKey(raced, grant.id, { uid: UID }, "sk-or-v1-handed-later-key", now())).toBe(false)
      expect(await store.get(`mcp:grant-or-pending:${grant.id}`)).toBeNull()
    })

    it("a revoke right after a refresh also ends the tokens that refresh issued", async () => {
      const { client, tokens, grant } = await connectGrant(store, { now: now(), openrouterKey: "sk-or-v1-abcdefghijklmnop" })
      const fresh = await refreshTokens(store, { refreshToken: tokens.refresh_token, clientId: client.client_id }, ORIGIN, now())
      if (!fresh.ok) throw new Error("refresh failed")
      expect(await revokeGrant(store, grant.id, { uid: UID })).toBe(true)
      const auth = await authenticateAccessToken(store, fresh.body.access_token, ORIGIN, now())
      expect(auth.ok).toBe(false)
      expect((await refreshTokens(store, { refreshToken: fresh.body.refresh_token, clientId: client.client_id }, ORIGIN, now())).ok).toBe(false)
    })

    it("a grant whose record was written back after its revocation is never served", async () => {
      const { tokens, grant } = await connectGrant(store, { now: now() })
      const stale = await store.get(`mcp:grant:${grant.id}`)
      expect(await revokeGrant(store, grant.id, { uid: UID })).toBe(true)
      // A writer that ignored the tombstone (an older deployment, say) puts the record back.
      await store.set(`mcp:grant:${grant.id}`, stale as string, TTL.grantSeconds)
      expect(await getGrant(store, grant.id)).toBeNull()
      expect((await authenticateAccessToken(store, tokens.access_token, ORIGIN, now())).ok).toBe(false)
      // The tombstone outlives any copy a write could put back.
      clock += (TTL.grantSeconds + 1) * 1000
      expect(await store.get(`mcp:grant:${grant.id}`)).toBeNull()
    })

    it("a code redeemed twice at once: the second redemption's revoke beats the first one's activation", async () => {
      const client = await newClient(store)
      const { verifier, challenge } = pkcePair()
      const check = await checkAuthorizeRequest(store, authorizeParams(client, challenge), ORIGIN)
      if (!check.ok) throw new Error("bad request")
      const wallet = await createAgentWallet(UID)
      const { code, grant } = await approveAuthorization(store, { request: check.request, client, uid: UID, wallet, capMicro: 100_000, team: [], openrouterKey: "sk-or-v1-abcdefghijklmnop" }, now())
      const input = { code, codeVerifier: verifier, redirectUri: REDIRECT, clientId: client.client_id }
      let second: unknown = null
      const raced = racing(store, { op: "set", key: `mcp:grant:${grant.id}`, when: "before", run: async () => { second = await exchangeCode(store, input, ORIGIN, now()) } })
      const first = await exchangeCode(raced, input, ORIGIN, now())
      expect(second).toMatchObject({ ok: false, error: "invalid_grant" })
      expect(first).toMatchObject({ ok: false, error: "invalid_grant" })
      expect(await store.get(`mcp:grant:${grant.id}`)).toBeNull()
      expect(await listGrants(store, { uid: UID })).toEqual([])
    })
  })

  it("reads bearer tokens from the Authorization header", () => {
    expect(bearerToken(new Request(ORIGIN, { headers: { authorization: "Bearer abc" } }))).toBe("abc")
    expect(bearerToken(new Request(ORIGIN, { headers: { authorization: "Basic abc" } }))).toBeNull()
    expect(bearerToken(new Request(ORIGIN))).toBeNull()
  })
})
