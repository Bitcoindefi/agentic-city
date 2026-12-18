import type { AgentWalletRecord } from "@/lib/agent-wallet/cookie"
import type { KvStore } from "@/lib/security/kv-store"
import { MAX_GRANTS_PER_BROWSER, TTL, parseScopes, resourceUrl, type McpScope } from "@/lib/mcp/config"
import {
  isCodeChallenge,
  isTokenOf,
  newDataKey,
  newId,
  newToken,
  openGrantSecret,
  openPendingSecret,
  sealGrantSecret,
  sealPendingSecret,
  tokenHash,
  unwrapDataKey,
  verifyPkce,
  wrapDataKey,
  type Sealed,
} from "@/lib/mcp/crypto"
import type { McpAgent } from "@/lib/mcp/roster"
import { browserOwner, isOwnerTag, type AgentOwner } from "@/lib/solana/agent-owner"
import { SOLANA_DEVNET_NETWORK } from "@/lib/solana/payment-constants"

// The OAuth 2.1 authorization server behind the MCP endpoint, on top of the shared KV store:
// dynamic client registration (RFC 7591), authorization code + PKCE S256, rotating refresh
// tokens, revocation (RFC 7009). Every token is opaque and stored only as a hash. Failures come
// back as OAuth error objects, never as exceptions, except when the store itself is down.

export type OAuthError = { ok: false; status: number; error: string; error_description: string }

function oauthError(error: string, description: string, status = 400): OAuthError {
  return { ok: false, status, error, error_description: description }
}

export type McpClient = {
  client_id: string
  client_name: string
  redirect_uris: string[]
  grant_types: string[]
  response_types: string[]
  token_endpoint_auth_method: "none"
  client_id_issued_at: number
  client_uri?: string
}

/**
 * One MCP client approved by one browser. Custody note: on devnet the grant keeps an encrypted
 * copy of the agents' wallet seed (opened only with a live token of this client). A mainnet
 * launch must replace this seed escrow with a per-grant allowance wallet, funded up to the
 * grant's cap, so a client never holds a key to the person's whole wallet.
 */
export type Grant = {
  v: 1
  id: string
  /**
   * The browser id (ac_uid) that approved this client. The agents' wallet and the per-browser
   * daily spend stay with it, even when a Google account owns the grant (as in the chat).
   */
  uid: string
  /**
   * Who owns the grant, resolved at consent like the chat does: the Google account when the person
   * was signed in, else the browser. Only the keyed owner tag is kept, never an email. It scopes
   * owner attestation and 8004 reputation, and a Google owner may list and revoke the grant from
   * any browser. Grants approved before this field existed have none: see grantOwner().
   */
  owner?: AgentOwner
  clientId: string
  clientName: string
  redirectHost: string
  scopes: McpScope[]
  /** What this client may spend per UTC day, in micro-USDC. */
  capMicro: number
  /** The agents' wallet address the encrypted seed belongs to. */
  address: string
  /** Snapshot of the person's team at consent (names and roles only). */
  team: McpAgent[]
  /** The wallet seed, encrypted under the grant's data key (see lib/mcp/crypto.ts). */
  wallet: Sealed
  /**
   * The person's OpenRouter login key, encrypted under the same data key. Sealed at consent when
   * they had connected OpenRouter, or later from /connect through a pending hand-off (see
   * setPendingOpenRouterKey). Hires answer with it; absent when they never handed one over.
   */
  openrouter?: Sealed
  active: boolean
  createdAt: string
  refreshedAt: string
}

type CodeRecord = { grantId: string; clientId: string; redirectUri: string; challenge: string; scopes: McpScope[]; resource: string; exp: number; wrapped: Sealed }
type TokenRecord = { grantId: string; clientId: string; scopes: McpScope[]; resource: string; exp: number; wrapped: Sealed }

const KEY = {
  client: (id: string) => `mcp:client:${id}`,
  grant: (id: string) => `mcp:grant:${id}`,
  revoked: (id: string) => `mcp:grant-revoked:${id}`,
  /**
   * Grant ids of a browser as a JSON array, the only index 54eb3b7 reads. Still read (unioned with
   * the set) and kept up to date as a mirror, so a rollback to 54eb3b7 keeps listing and revoking
   * every grant: see updateLegacyIndex. Drop the mirror once no rollback target reads it.
   */
  legacyIndex: (uid: string) => `mcp:grants:${uid}`,
  code: (hash: string) => `mcp:code:${hash}`,
  codeUsed: (hash: string) => `mcp:code-used:${hash}`,
  access: (hash: string) => `mcp:at:${hash}`,
  refresh: (hash: string) => `mcp:rt:${hash}`,
  refreshUsed: (hash: string) => `mcp:rt-used:${hash}`,
  /** An OpenRouter key handed to an approved grant from /connect, waiting for its next request. */
  pendingOpenRouter: (id: string) => `mcp:grant-or-pending:${id}`,
}

async function readJson<T>(store: KvStore, key: string): Promise<T | null> {
  const raw = await store.get(key)
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

async function writeJson(store: KvStore, key: string, value: unknown, ttlSeconds: number): Promise<void> {
  await store.set(key, JSON.stringify(value), ttlSeconds)
}

const nowSeconds = (now: Date) => Math.floor(now.getTime() / 1000)

// ---------------------------------------------------------------- client registration

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:"])

/** https anywhere, http only on loopback (RFC 8252), or a private-use scheme such as cursor://. */
export function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 500) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.hash) return false
  if (url.protocol === "https:") return true
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname)
  if (BLOCKED_SCHEMES.has(url.protocol)) return false
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol)
}

function cleanName(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim() : ""
  return text.slice(0, 80)
}

export async function registerClient(store: KvStore, body: unknown, now: Date = new Date()): Promise<{ ok: true; client: McpClient } | OAuthError> {
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "Send the client metadata as a JSON object.")
  const meta = body as Record<string, unknown>
  const redirects = meta.redirect_uris
  if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > 10) {
    return oauthError("invalid_redirect_uri", "redirect_uris must list between 1 and 10 URIs.")
  }
  if (!redirects.every(isAllowedRedirectUri)) {
    return oauthError("invalid_redirect_uri", "Each redirect URI must be https, http on localhost, or a private-use scheme, without a fragment.")
  }
  const grantTypes = Array.isArray(meta.grant_types) ? meta.grant_types.map(String) : ["authorization_code", "refresh_token"]
  if (!grantTypes.includes("authorization_code") || grantTypes.some((type) => type !== "authorization_code" && type !== "refresh_token")) {
    return oauthError("invalid_client_metadata", "Only the authorization_code and refresh_token grants are supported.")
  }
  const responseTypes = Array.isArray(meta.response_types) ? meta.response_types.map(String) : ["code"]
  if (responseTypes.some((type) => type !== "code")) return oauthError("invalid_client_metadata", "Only response_type code is supported.")

  const client: McpClient = {
    client_id: newToken("client"),
    client_name: cleanName(meta.client_name) || "Cliente MCP sin nombre",
    redirect_uris: redirects as string[],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    // Public clients only: a desktop or CLI client cannot keep a secret, PKCE protects the code.
    token_endpoint_auth_method: "none",
    client_id_issued_at: nowSeconds(now),
  }
  if (typeof meta.client_uri === "string" && /^https:\/\//.test(meta.client_uri) && meta.client_uri.length <= 300) client.client_uri = meta.client_uri
  // Short-lived until the client completes a code exchange (see exchangeCode).
  await writeJson(store, KEY.client(client.client_id), client, TTL.pendingClientSeconds)
  return { ok: true, client }
}

export async function getClient(store: KvStore, clientId: unknown): Promise<McpClient | null> {
  if (typeof clientId !== "string" || !/^mcpc_[A-Za-z0-9_-]{43}$/.test(clientId)) return null
  return readJson<McpClient>(store, KEY.client(clientId))
}

// ---------------------------------------------------------------- authorization request

export type AuthorizeRequest = {
  clientId: string
  redirectUri: string
  state: string | null
  codeChallenge: string
  scopes: McpScope[]
  resource: string
}

export type AuthorizeCheck =
  | { ok: true; request: AuthorizeRequest; client: McpClient }
  /**
   * Errors found before consent are always shown on this site, never redirected (`redirect` is
   * always null): anyone can register a client with any https redirect URI, so a redirect here
   * would turn /mcp/authorize into an open redirector that needs no click. The client's redirect
   * URI is used only after the person presses Approve or Deny (POST /api/mcp/oauth/authorize).
   */
  | { ok: false; error: string; description: string; redirect: null }

export function errorRedirect(redirectUri: string, error: string, description: string, state: string | null, issuer: string): string {
  const url = new URL(redirectUri)
  url.searchParams.set("error", error)
  url.searchParams.set("error_description", description)
  if (state) url.searchParams.set("state", state)
  url.searchParams.set("iss", issuer)
  return url.toString()
}

function sameResource(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "")
}

/**
 * Validates an authorization request. Every error is shown to the person (redirect: null), never
 * sent to the client's redirect URI: see AuthorizeCheck.
 */
export async function checkAuthorizeRequest(store: KvStore, params: URLSearchParams, origin: string): Promise<AuthorizeCheck> {
  const fail = (error: string, description: string): AuthorizeCheck => ({ ok: false, error, description, redirect: null })
  const client = await getClient(store, params.get("client_id"))
  if (!client) return fail("invalid_client", "Este cliente MCP no está registrado (o su registro venció). Volvé a conectarlo desde tu cliente.")
  const redirectUri = params.get("redirect_uri") ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "")
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return fail("invalid_request", "La dirección de retorno no coincide con la que registró el cliente.")
  }
  const state = params.get("state")
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "El cliente pidió un tipo de respuesta que no existe acá (solo response_type=code).")
  const challenge = params.get("code_challenge")
  if (!isCodeChallenge(challenge)) return fail("invalid_request", "El cliente no mandó PKCE (code_challenge S256), que es obligatorio.")
  if (params.get("code_challenge_method") !== "S256") return fail("invalid_request", "El cliente pidió un método PKCE que no aceptamos (solo S256).")
  const scopes = parseScopes(params.get("scope"))
  if (!scopes) return fail("invalid_scope", "Ninguno de los permisos que pidió el cliente existe acá.")
  const resource = params.get("resource") ?? resourceUrl(origin)
  if (!sameResource(resource, resourceUrl(origin))) return fail("invalid_target", "El cliente pidió acceso a otro servidor: este solo da permisos para su propio MCP.")
  return { ok: true, client, request: { clientId: client.client_id, redirectUri, state, codeChallenge: challenge, scopes, resource: resourceUrl(origin) } }
}

// ---------------------------------------------------------------- grants and codes

/** Grants pay on this network only; sealing a wallet seed anywhere else is refused. */
export const GRANT_NETWORK = SOLANA_DEVNET_NETWORK

/**
 * The person approved: stores the grant (with an encrypted copy of the wallet seed and, when they
 * connected OpenRouter, of their OpenRouter key) and returns a single-use authorization code. The
 * grant stays inactive, and expires with the code, until the client exchanges it.
 * Refuses (throws) unless the wallet's network is Solana devnet: see the custody note on Grant.
 */
export async function approveAuthorization(
  store: KvStore,
  input: {
    request: AuthorizeRequest
    client: McpClient
    uid: string
    wallet: AgentWalletRecord
    capMicro: number
    team: McpAgent[]
    /** The person's OpenRouter login key, if they connected OpenRouter in this browser. */
    openrouterKey?: string | null
    /** CAIP-2 network of the agents' wallet (Solana devnet by default). */
    network?: string
    /** The owner resolved at consent (Google when signed in, else this browser). */
    owner?: AgentOwner | null
  },
  now: Date = new Date(),
): Promise<{ code: string; grant: Grant }> {
  if ((input.network ?? GRANT_NETWORK) !== SOLANA_DEVNET_NETWORK) {
    throw new Error("MCP grants keep a wallet seed only on Solana devnet.")
  }
  const grantId = newId()
  const dataKey = newDataKey()
  const iso = now.toISOString()
  let openrouter: Sealed | undefined
  if (typeof input.openrouterKey === "string" && input.openrouterKey.length >= 8) {
    const keyBytes = Buffer.from(input.openrouterKey, "utf8")
    openrouter = sealGrantSecret(dataKey, keyBytes, grantId, "openrouter")
    keyBytes.fill(0)
  }
  const owner = validOwner(input.owner)
  const grant: Grant = {
    v: 1,
    id: grantId,
    uid: input.uid,
    ...(owner ? { owner } : {}),
    clientId: input.client.client_id,
    clientName: input.client.client_name,
    redirectHost: redirectHost(input.request.redirectUri),
    scopes: input.request.scopes,
    capMicro: input.capMicro,
    address: input.wallet.address,
    team: input.team,
    wallet: sealGrantSecret(dataKey, input.wallet.seed, grantId, "seed", input.wallet.address),
    ...(openrouter ? { openrouter } : {}),
    active: false,
    createdAt: iso,
    refreshedAt: iso,
  }
  const code = newToken("code")
  const record: CodeRecord = {
    grantId,
    clientId: input.client.client_id,
    redirectUri: input.request.redirectUri,
    challenge: input.request.codeChallenge,
    scopes: input.request.scopes,
    resource: input.request.resource,
    exp: nowSeconds(now) + TTL.codeSeconds,
    wrapped: wrapDataKey(dataKey, code, grantId, "code"),
  }
  await writeJson(store, KEY.grant(grantId), grant, TTL.codeSeconds + 60)
  await writeJson(store, KEY.code(tokenHash(code)), record, TTL.codeSeconds)
  dataKey.fill(0)
  return { code, grant }
}

function validOwner(value: unknown): AgentOwner | null {
  if (!value || typeof value !== "object") return null
  const { kind, tag } = value as Record<string, unknown>
  return (kind === "google" || kind === "browser") && isOwnerTag(tag) ? { kind, tag } : null
}

/**
 * The owner a grant attests and scopes reputation with: the one stored at consent, or for a grant
 * approved before owners were stored, the browser that approved it. Null without an owner secret.
 */
export function grantOwner(grant: Pick<Grant, "uid" | "owner">): AgentOwner | null {
  return validOwner(grant.owner) ?? browserOwner(grant.uid)
}

/** The Google owner tag of a grant, or null when only its browser owns it. */
function googleTagOf(grant: Pick<Grant, "owner">): string | null {
  const owner = validOwner(grant.owner)
  return owner?.kind === "google" ? owner.tag : null
}

export function redirectHost(uri: string): string {
  try {
    const url = new URL(uri)
    return url.host ? `${url.protocol}//${url.host}` : url.protocol
  } catch {
    return ""
  }
}

export function successRedirect(redirectUri: string, code: string, state: string | null, issuer: string): string {
  const url = new URL(redirectUri)
  url.searchParams.set("code", code)
  if (state) url.searchParams.set("state", state)
  url.searchParams.set("iss", issuer)
  return url.toString()
}

const GRANT_ID = /^[0-9a-f]{32}$/

/**
 * A revoked grant leaves a tombstone that outlives any copy of the grant a concurrent write could
 * put back (every grant write uses at most TTL.grantSeconds), so a revocation always sticks.
 */
const REVOKED_TTL_SECONDS = TTL.grantSeconds + 24 * 60 * 60

async function isRevoked(store: KvStore, grantId: string): Promise<boolean> {
  return (await store.get(KEY.revoked(grantId))) !== null
}

export async function getGrant(store: KvStore, grantId: string): Promise<Grant | null> {
  if (!GRANT_ID.test(grantId)) return null
  const grant = await readJson<Grant>(store, KEY.grant(grantId))
  if (grant?.v !== 1) return null
  // A copy written back by a write that raced a revocation is never served.
  return (await isRevoked(store, grantId)) ? null : grant
}

/**
 * Writes an existing grant back (activation, refresh) unless it was revoked meanwhile. The
 * tombstone is checked again after the write: eraseGrant writes its tombstone before it deletes,
 * so either this check sees the tombstone and deletes the copy, or the revocation's delete lands
 * after this write and removes it. Returns false when the grant was revoked.
 */
async function writeLiveGrant(store: KvStore, grant: Grant): Promise<boolean> {
  if (await isRevoked(store, grant.id)) return false
  await writeJson(store, KEY.grant(grant.id), grant, TTL.grantSeconds)
  if (!(await isRevoked(store, grant.id))) return true
  await store.del(KEY.grant(grant.id))
  return false
}

/**
 * Tombstone first, then delete: the order writeLiveGrant and setPendingOpenRouterKey rely on. The
 * OpenRouter key waiting for the grant goes with it.
 */
async function eraseGrant(store: KvStore, grantId: string): Promise<void> {
  await store.set(KEY.revoked(grantId), "1", REVOKED_TTL_SECONDS)
  await store.del(KEY.grant(grantId))
  await store.del(KEY.pendingOpenRouter(grantId))
}

// ---------------------------------------------------------------- per-owner grant index

/**
 * Who a grant is listed under. Every grant is listed under the browser (ac_uid) that approved it;
 * a grant owned by a Google account is also listed under that account's owner tag, so it can be
 * seen and revoked from any browser signed into the account. The key carries the owner's kind, so
 * the two never share a key.
 */
export type GrantIndexOwner = { kind: "browser" | "google"; id: string }

/**
 * The owner's grant ids, kept as a Redis set so that concurrent code exchanges never drop one
 * another's id. A new key on purpose: the legacy JSON string under KEY.legacyIndex would make
 * SADD fail with WRONGTYPE.
 */
export function indexKey(owner: GrantIndexOwner): string {
  return `mcp:grantset:${owner.kind}:${owner.id}`
}

const browserIndex = (uid: string): GrantIndexOwner => ({ kind: "browser", id: uid })
const googleIndex = (tag: string): GrantIndexOwner => ({ kind: "google", id: tag })

/** Every index a grant is listed under: its browser and, when it has one, its Google owner. */
function indexesOf(grant: Pick<Grant, "uid" | "owner">): GrantIndexOwner[] {
  const google = googleTagOf(grant)
  return google ? [browserIndex(grant.uid), googleIndex(google)] : [browserIndex(grant.uid)]
}

/**
 * Outlives the grants it lists: SADD refreshes it when a grant is added, and every token refresh
 * lists the grant again (relistGrant), so a grant kept alive by refreshes never outlives its entry.
 */
const INDEX_TTL_SECONDS = TTL.grantSeconds * 3

/** The ids in a browser's legacy JSON index (empty when there is none or it does not parse). */
async function readLegacyIndex(store: KvStore, uid: string): Promise<string[]> {
  const raw = await store.get(KEY.legacyIndex(uid))
  if (raw === null) return []
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    // A corrupt legacy index lists nothing.
  }
  return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === "string" && GRANT_ID.test(id)))] : []
}

/**
 * Keeps the legacy JSON index in step with the set, in 54eb3b7's format (oldest first, at most
 * MAX_GRANTS_PER_BROWSER ids), so that a rollback still lists and revokes every grant of the
 * browser. It is a mirror only: this build reads the set and the legacy array together, so an id a
 * concurrent write drops from the array is still listed through the set. Never created just to
 * remove an id.
 */
async function updateLegacyIndex(store: KvStore, uid: string, change: { add?: string; remove?: string[] }): Promise<void> {
  const raw = await store.get(KEY.legacyIndex(uid))
  if (raw === null && !change.add) return
  const removed = new Set([...(change.remove ?? []), ...(change.add ? [change.add] : [])])
  const kept = (await readLegacyIndex(store, uid)).filter((id) => !removed.has(id))
  const next = (change.add ? [...kept, change.add] : kept).slice(-MAX_GRANTS_PER_BROWSER)
  await writeJson(store, KEY.legacyIndex(uid), next, INDEX_TTL_SECONDS)
}

/** Every grant id listed for the owner (the set plus, for a browser, its legacy index), deduped. */
async function indexedIds(store: KvStore, owner: GrantIndexOwner): Promise<string[]> {
  const legacy = owner.kind === "browser" ? await readLegacyIndex(store, owner.id) : []
  const members = await store.smembers(indexKey(owner))
  return [...new Set([...legacy, ...members])].filter((id) => GRANT_ID.test(id))
}

const oldestFirst = (a: Grant, b: Grant) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)

/**
 * Lists a grant under its owner. Past the per-owner limit the oldest connections (by createdAt)
 * are revoked rather than kept forever; the grant being added always stays. A set has no order,
 * so the listed grants are read: ids whose grant is gone (expired or revoked) are dropped first.
 * Ids still only in a browser's legacy index count towards the limit too. Returns the ids it
 * dropped (gone or evicted), for the legacy mirror.
 */
async function addToIndex(store: KvStore, owner: GrantIndexOwner, grantId: string): Promise<string[]> {
  const key = indexKey(owner)
  await store.sadd(key, grantId, INDEX_TTL_SECONDS)
  const legacy = owner.kind === "browser" ? await readLegacyIndex(store, owner.id) : []
  const ids = [...new Set([...legacy, ...(await store.smembers(key))])]
  if (ids.length <= MAX_GRANTS_PER_BROWSER) return []
  const live: Grant[] = []
  const dropped: string[] = []
  for (const id of ids) {
    const grant = GRANT_ID.test(id) ? await getGrant(store, id) : null
    if (grant?.active) {
      live.push(grant)
    } else {
      await store.srem(key, id)
      dropped.push(id)
    }
  }
  const excess = live.length - MAX_GRANTS_PER_BROWSER
  if (excess <= 0) return dropped
  const evicted = live.filter((grant) => grant.id !== grantId).sort(oldestFirst).slice(0, excess)
  for (const grant of evicted) {
    await eraseGrant(store, grant.id)
    await store.srem(key, grant.id)
    dropped.push(grant.id)
  }
  return dropped
}

/**
 * Lists a grant again under every index it belongs to, which also refreshes each set's TTL (SADD
 * is idempotent). Run on every token refresh. Best effort: a failure only skips this refresh.
 */
async function relistGrant(store: KvStore, grant: Grant): Promise<void> {
  try {
    for (const owner of indexesOf(grant)) await store.sadd(indexKey(owner), grant.id, INDEX_TTL_SECONDS)
  } catch {
    // The next refresh tries again; the set still lives INDEX_TTL_SECONDS from its last refresh.
  }
}

/** Unlists a grant from every index it is in (its browser's set and legacy index, its Google owner's set). */
async function removeFromIndexes(store: KvStore, grant: Grant): Promise<void> {
  for (const owner of indexesOf(grant)) await store.srem(indexKey(owner), grant.id)
  await updateLegacyIndex(store, grant.uid, { remove: [grant.id] })
}

/**
 * Who is looking at the connected clients: this browser's id (null when it has none yet) and,
 * when the person is signed in with Google, the account's owner tag.
 */
export type GrantViewer = { uid: string | null; googleTag?: string | null }

/** A grant may be listed and revoked from the browser that approved it, or by its Google owner. */
function viewerOwns(grant: Grant, viewer: GrantViewer): boolean {
  if (viewer.uid && grant.uid === viewer.uid) return true
  const google = googleTagOf(grant)
  return Boolean(google && viewer.googleTag && google === viewer.googleTag)
}

/**
 * Deletes a grant with everything sealed in it (the wallet seed and the OpenRouter key). Tokens of
 * a deleted grant stop working at once, and the revocation sticks: a refresh or code exchange
 * already in flight cannot write the grant back (see writeLiveGrant).
 * With a `viewer`, only a grant that viewer owns is revoked (see viewerOwns). Without one (the
 * server revoking after a reused code or refresh token) the tombstone is written even when the
 * grant is already gone.
 */
export async function revokeGrant(store: KvStore, grantId: string, viewer?: GrantViewer): Promise<boolean> {
  if (!GRANT_ID.test(grantId)) return false
  const grant = await getGrant(store, grantId)
  if (viewer !== undefined && (!grant || !viewerOwns(grant, viewer))) return false
  await eraseGrant(store, grantId)
  if (!grant) return false
  await removeFromIndexes(store, grant)
  return true
}

// ---------------------------------------------------------------- OpenRouter hand-off after consent

/** A pending OpenRouter key: sealed under the server secret and the grant id (sealPendingSecret). */
type PendingOpenRouter = { v: 1; sealed: Sealed; createdAt: string }

/**
 * Hands the person's OpenRouter key to a client they already approved, from /connect. The browser
 * never holds the client's token, so it cannot seal under the grant's data key: the key waits in
 * a pending record (sealed under the server secret and the grant id, TTL.pendingOpenRouterSeconds)
 * until the client's next request moves it into the grant (absorbPendingOpenRouter). At rest it has
 * the protection of the sealed OpenRouter cookie it was copied from, and it lives only until then.
 * A grant that already has a key gets the new one (the person logged in to OpenRouter again).
 * Only a live, active grant the viewer owns (the same rule as revokeGrant) is accepted. A record
 * that lands after a revocation is deleted again: the tombstone is checked after the write, and
 * eraseGrant deletes the record after writing the tombstone.
 */
export async function setPendingOpenRouterKey(store: KvStore, grantId: string, viewer: GrantViewer, openrouterKey: string, now: Date = new Date()): Promise<boolean> {
  if (!GRANT_ID.test(grantId) || typeof openrouterKey !== "string" || openrouterKey.length < 8) return false
  const grant = await getGrant(store, grantId)
  if (!grant?.active || !viewerOwns(grant, viewer)) return false
  const keyBytes = Buffer.from(openrouterKey, "utf8")
  let record: PendingOpenRouter
  try {
    record = { v: 1, sealed: sealPendingSecret(keyBytes, grantId, "openrouter"), createdAt: now.toISOString() }
  } finally {
    keyBytes.fill(0)
  }
  await writeJson(store, KEY.pendingOpenRouter(grantId), record, TTL.pendingOpenRouterSeconds)
  if (!(await isRevoked(store, grantId))) return true
  await store.del(KEY.pendingOpenRouter(grantId))
  return false
}

/** A pending OpenRouter key as read from the store: its raw record, and the key sealed for the grant. */
type PendingTake = { raw: string; openrouter: Sealed }

/**
 * Reads the OpenRouter key waiting for a grant and seals it under the grant's data key. Null when
 * none waits. A record that does not open (corrupt, or the server secret changed) is dropped.
 */
async function takePendingOpenRouter(store: KvStore, grantId: string, dataKey: Buffer): Promise<PendingTake | null> {
  const key = KEY.pendingOpenRouter(grantId)
  const raw = await store.get(key)
  if (raw === null) return null
  let pending: PendingOpenRouter | null = null
  try {
    pending = JSON.parse(raw) as PendingOpenRouter
  } catch {
    // Corrupt: dropped below.
  }
  const plain = pending?.v === 1 && pending.sealed ? openPendingSecret(pending.sealed, grantId, "openrouter") : null
  if (!plain || plain.length < 8) {
    plain?.fill(0)
    await store.del(key)
    return null
  }
  try {
    return { raw, openrouter: sealGrantSecret(dataKey, plain, grantId, "openrouter") }
  } finally {
    plain.fill(0)
  }
}

/**
 * Deletes the pending record once the grant holds its key, only if it is still the one read: a key
 * handed over again meanwhile waits for the next request (a small window remains, as the store has
 * no compare-and-delete).
 */
async function settlePendingOpenRouter(store: KvStore, grantId: string, taken: PendingTake): Promise<void> {
  const key = KEY.pendingOpenRouter(grantId)
  if ((await store.get(key)) === taken.raw) await store.del(key)
}

/**
 * Moves a pending OpenRouter key into the grant: sealed under the data key the client's token just
 * opened, written back through writeLiveGrant (so a revoked grant never comes back), then the
 * pending record is deleted. Returns the grant to serve this request with, or null when the grant
 * was revoked meanwhile.
 * A token refresh running at the same time rewrites the grant too; it takes the pending key the
 * same way (see refreshTokens), so whichever write lands last still carries the key.
 */
async function absorbPendingOpenRouter(store: KvStore, grant: Grant, dataKey: Buffer): Promise<Grant | null> {
  const taken = await takePendingOpenRouter(store, grant.id, dataKey)
  if (!taken) return grant
  const updated: Grant = { ...grant, openrouter: taken.openrouter }
  if (!(await writeLiveGrant(store, updated))) {
    await store.del(KEY.pendingOpenRouter(grant.id))
    return null
  }
  await settlePendingOpenRouter(store, grant.id, taken)
  return updated
}

/** Whether an OpenRouter key is waiting for the grant's next request. */
async function hasPendingOpenRouter(store: KvStore, grantId: string): Promise<boolean> {
  return (await store.get(KEY.pendingOpenRouter(grantId))) !== null
}

export type GrantSummary = {
  id: string
  clientName: string
  redirectHost: string
  scopes: McpScope[]
  capMicro: number
  /** True when hires answer with the person's own OpenRouter login. */
  ownModel: boolean
  /** True when an OpenRouter key handed over from /connect waits for the client's next request. */
  pendingOwnModel: boolean
  createdAt: string
  lastRefreshAt: string
  /**
   * True when the viewer's own Google account owns it: it can be seen and revoked from any browser
   * signed into that account.
   */
  google: boolean
  /**
   * True when a Google account owns it but not the viewer's (the viewer is signed out, or signed
   * into another account): it is listed only because this browser approved it.
   */
  otherAccount: boolean
  /** True when this browser approved it (false for a Google-owned grant from another browser). */
  thisBrowser: boolean
}

/**
 * The viewer's live connections, oldest first: this browser's (old grants from the legacy index
 * included) plus, when signed in with Google, the account's from any browser. Deduped.
 */
export async function listGrants(store: KvStore, viewer: GrantViewer): Promise<GrantSummary[]> {
  const ids = new Set<string>()
  if (viewer.uid) for (const id of await indexedIds(store, browserIndex(viewer.uid))) ids.add(id)
  if (viewer.googleTag && isOwnerTag(viewer.googleTag)) for (const id of await indexedIds(store, googleIndex(viewer.googleTag))) ids.add(id)
  const live: Grant[] = []
  for (const id of ids) {
    const grant = await getGrant(store, id)
    if (grant?.active && viewerOwns(grant, viewer)) live.push(grant)
  }
  const summaries: GrantSummary[] = []
  for (const grant of live.sort(oldestFirst)) {
    const google = googleTagOf(grant)
    const viewersAccount = google !== null && Boolean(viewer.googleTag) && google === viewer.googleTag
    summaries.push({
      id: grant.id,
      clientName: grant.clientName,
      redirectHost: grant.redirectHost,
      scopes: grant.scopes,
      capMicro: grant.capMicro,
      ownModel: Boolean(grant.openrouter),
      pendingOwnModel: await hasPendingOpenRouter(store, grant.id),
      createdAt: grant.createdAt,
      lastRefreshAt: grant.refreshedAt,
      google: viewersAccount,
      otherAccount: google !== null && !viewersAccount,
      thisBrowser: Boolean(viewer.uid) && grant.uid === viewer.uid,
    })
  }
  return summaries
}

// ---------------------------------------------------------------- tokens

export type TokenResponse = { ok: true; body: { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string } }

async function issueTokens(store: KvStore, grant: Grant, dataKey: Buffer, scopes: McpScope[], resource: string, now: Date): Promise<TokenResponse> {
  const access = newToken("access")
  const refresh = newToken("refresh")
  const base = { grantId: grant.id, clientId: grant.clientId, scopes, resource }
  const accessRecord: TokenRecord = { ...base, exp: nowSeconds(now) + TTL.accessSeconds, wrapped: wrapDataKey(dataKey, access, grant.id, "access") }
  const refreshRecord: TokenRecord = { ...base, exp: nowSeconds(now) + TTL.refreshSeconds, wrapped: wrapDataKey(dataKey, refresh, grant.id, "refresh") }
  await writeJson(store, KEY.access(tokenHash(access)), accessRecord, TTL.accessSeconds)
  await writeJson(store, KEY.refresh(tokenHash(refresh)), refreshRecord, TTL.refreshSeconds)
  return { ok: true, body: { access_token: access, token_type: "Bearer", expires_in: TTL.accessSeconds, refresh_token: refresh, scope: scopes.join(" ") } }
}

export async function exchangeCode(
  store: KvStore,
  input: { code: unknown; codeVerifier: unknown; redirectUri: unknown; clientId: unknown; resource?: unknown },
  origin: string,
  now: Date = new Date(),
): Promise<TokenResponse | OAuthError> {
  if (!isTokenOf("code", input.code)) return oauthError("invalid_grant", "The authorization code is not valid.")
  const hash = tokenHash(input.code)
  // Single use, even under concurrency: the first redemption claims the code.
  const fresh = await store.set(KEY.codeUsed(hash), "1", TTL.codeSeconds * 5, { onlyIfAbsent: true })
  const record = await readJson<CodeRecord>(store, KEY.code(hash))
  if (!fresh) {
    // A code used twice may have been stolen: the grant it created is revoked (OAuth 2.1, 4.1.3).
    if (record) await revokeGrant(store, record.grantId)
    return oauthError("invalid_grant", "This authorization code was already used.")
  }
  // The record stays until it expires so that a second redemption can find and revoke its grant.
  if (!record || record.exp < nowSeconds(now)) return oauthError("invalid_grant", "The authorization code expired. Connect again.")
  if (record.clientId !== input.clientId) return oauthError("invalid_grant", "The code was issued to another client.")
  if (input.redirectUri !== undefined && input.redirectUri !== record.redirectUri) return oauthError("invalid_grant", "redirect_uri does not match the authorization request.")
  if (!verifyPkce(input.codeVerifier, record.challenge)) return oauthError("invalid_grant", "PKCE verification failed.")
  if (typeof input.resource === "string" && !sameResource(input.resource, resourceUrl(origin))) return oauthError("invalid_target", "This server only issues tokens for its own MCP endpoint.")
  const grant = await getGrant(store, record.grantId)
  if (!grant) return oauthError("invalid_grant", "The approval expired. Connect again.")
  const dataKey = unwrapDataKey(record.wrapped, input.code, grant.id, "code")
  if (!dataKey) return oauthError("invalid_grant", "The approval could not be opened. Connect again.")

  const active: Grant = { ...grant, active: true, refreshedAt: now.toISOString() }
  if (!(await writeLiveGrant(store, active))) {
    dataKey.fill(0)
    return oauthError("invalid_grant", "This connection was revoked. Connect again.")
  }
  for (const owner of indexesOf(grant)) {
    const dropped = await addToIndex(store, owner, grant.id)
    if (owner.kind === "browser") await updateLegacyIndex(store, owner.id, { add: grant.id, remove: dropped })
  }
  // A client that completed an exchange is in real use: its registration now keeps the long TTL.
  const client = await getClient(store, record.clientId)
  if (client) await writeJson(store, KEY.client(client.client_id), client, TTL.clientSeconds)
  try {
    return await issueTokens(store, active, dataKey, record.scopes, record.resource, now)
  } finally {
    dataKey.fill(0)
  }
}

export async function refreshTokens(
  store: KvStore,
  input: { refreshToken: unknown; clientId: unknown; scope?: unknown; resource?: unknown },
  origin: string,
  now: Date = new Date(),
): Promise<TokenResponse | OAuthError> {
  if (!isTokenOf("refresh", input.refreshToken)) return oauthError("invalid_grant", "The refresh token is not valid.")
  // RFC 8707: a resource on refresh must name this server's MCP endpoint. Checked before the
  // token is consumed, so a client that sent the wrong one can retry with the same token.
  if (typeof input.resource === "string" && !sameResource(input.resource, resourceUrl(origin))) {
    return oauthError("invalid_target", "This server only issues tokens for its own MCP endpoint.")
  }
  const token = input.refreshToken
  const hash = tokenHash(token)
  const reused = await store.get(KEY.refreshUsed(hash))
  if (reused) {
    // Refresh tokens rotate: one presented twice means two parties hold it. Revoke the grant.
    await revokeGrant(store, reused)
    return oauthError("invalid_grant", "This refresh token was already used; the connection was revoked for safety. Connect again.")
  }
  const record = await readJson<TokenRecord>(store, KEY.refresh(hash))
  if (!record || record.exp < nowSeconds(now)) return oauthError("invalid_grant", "The refresh token expired or was revoked. Connect again.")
  if (record.clientId !== input.clientId) return oauthError("invalid_grant", "The refresh token was issued to another client.")
  const claimed = await store.set(KEY.refreshUsed(hash), record.grantId, TTL.refreshSeconds, { onlyIfAbsent: true })
  if (!claimed) {
    await revokeGrant(store, record.grantId)
    return oauthError("invalid_grant", "This refresh token was already used; the connection was revoked for safety. Connect again.")
  }
  await store.del(KEY.refresh(hash))
  const grant = await getGrant(store, record.grantId)
  if (!grant || !grant.active) return oauthError("invalid_grant", "This connection was revoked. Connect again.")
  let scopes = record.scopes
  if (typeof input.scope === "string" && input.scope.trim()) {
    const asked = parseScopes(input.scope)
    if (!asked || asked.some((scope) => !record.scopes.includes(scope))) return oauthError("invalid_scope", "A refresh cannot add scopes.")
    scopes = asked
  }
  const dataKey = unwrapDataKey(record.wrapped, token, grant.id, "refresh")
  if (!dataKey) return oauthError("invalid_grant", "The connection could not be opened. Connect again.")
  // A request on the old access token may be moving a pending OpenRouter key into the grant right
  // now (absorbPendingOpenRouter). Read the pending record first, then the grant: either the record
  // is still there and this write takes its key too, or it is gone, which happens only after the
  // absorb wrote the key, so the grant read next already has it. The write never drops the key.
  let taken: PendingTake | null = null
  try {
    taken = await takePendingOpenRouter(store, grant.id, dataKey)
  } catch {
    // The key keeps waiting for the client's next request.
  }
  const latest = await getGrant(store, grant.id)
  if (!latest?.active) {
    dataKey.fill(0)
    return oauthError("invalid_grant", "This connection was revoked. Connect again.")
  }
  const touched: Grant = { ...latest, ...(taken ? { openrouter: taken.openrouter } : {}), refreshedAt: now.toISOString() }
  if (!(await writeLiveGrant(store, touched))) {
    dataKey.fill(0)
    if (taken) await store.del(KEY.pendingOpenRouter(grant.id))
    return oauthError("invalid_grant", "This connection was revoked. Connect again.")
  }
  if (taken) await settlePendingOpenRouter(store, grant.id, taken)
  await relistGrant(store, touched)
  try {
    return await issueTokens(store, touched, dataKey, scopes, record.resource, now)
  } finally {
    dataKey.fill(0)
  }
}

/** RFC 7009: revoking a refresh token ends the whole grant; an access token only itself. */
export async function revokeToken(store: KvStore, token: unknown): Promise<void> {
  if (isTokenOf("refresh", token)) {
    const record = await readJson<TokenRecord>(store, KEY.refresh(tokenHash(token)))
    await store.del(KEY.refresh(tokenHash(token)))
    if (record) await revokeGrant(store, record.grantId)
    return
  }
  if (isTokenOf("access", token)) await store.del(KEY.access(tokenHash(token)))
}

export type AuthenticatedGrant = { grant: Grant; scopes: McpScope[]; dataKey: Buffer }

export type AuthResult = { ok: true; value: AuthenticatedGrant } | { ok: false; error: "invalid_token"; description: string }

/**
 * Checks a bearer token for the MCP endpoint and opens the grant's data key with it. With the data
 * key open, an OpenRouter key handed over from /connect is moved into the grant (see
 * absorbPendingOpenRouter), so this very request already hires with it. A failure to move it never
 * fails the request: the key keeps waiting for the next one.
 */
export async function authenticateAccessToken(store: KvStore, token: string | null, origin: string, now: Date = new Date()): Promise<AuthResult> {
  const invalid = (description: string): AuthResult => ({ ok: false, error: "invalid_token", description })
  if (!token || !isTokenOf("access", token)) return invalid("Missing or malformed access token.")
  const record = await readJson<TokenRecord>(store, KEY.access(tokenHash(token)))
  if (!record || record.exp < nowSeconds(now)) return invalid("The access token expired or was revoked.")
  if (!sameResource(record.resource, resourceUrl(origin))) return invalid("The access token was issued for another resource.")
  const grant = await getGrant(store, record.grantId)
  if (!grant || !grant.active) return invalid("This connection was revoked in the browser.")
  const dataKey = unwrapDataKey(record.wrapped, token, grant.id, "access")
  if (!dataKey) return invalid("The access token could not be opened.")
  let served = grant
  try {
    const absorbed = await absorbPendingOpenRouter(store, grant, dataKey)
    if (!absorbed) {
      dataKey.fill(0)
      return invalid("This connection was revoked in the browser.")
    }
    served = absorbed
  } catch {
    // The store or the sealing failed: serve the grant as it was; the key waits for the next request.
  }
  return { ok: true, value: { grant: served, scopes: record.scopes, dataKey } }
}

/** The wallet seed of an authenticated grant. The caller zeroes it after use. */
export function openGrantSeed(value: AuthenticatedGrant): Uint8Array | null {
  const seed = openGrantSecret(value.dataKey, value.grant.wallet, value.grant.id, "seed", value.grant.address)
  return seed ? new Uint8Array(seed.buffer, seed.byteOffset, seed.length) : null
}

/** The person's OpenRouter key sealed in an authenticated grant, or null when it has none. */
export function openGrantOpenRouterKey(value: AuthenticatedGrant): string | null {
  if (!value.grant.openrouter) return null
  const plain = openGrantSecret(value.dataKey, value.grant.openrouter, value.grant.id, "openrouter")
  if (!plain) return null
  const key = plain.toString("utf8")
  plain.fill(0)
  return key.length >= 8 ? key : null
}

export function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization") ?? ""
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1] : null
}

