import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto"
import { serverSecrets } from "@/lib/connections/sealed-cookie"

// Cryptography for the MCP grants: opaque tokens (stored only as hashes), PKCE S256, and the
// envelope that keeps a grant's secrets usable only while one of its tokens is alive.
//
// A grant's secrets (the agents' wallet seed and, when the person logged in to OpenRouter, their
// OpenRouter key) are encrypted (AES-256-GCM) under a random per-grant data key. That data key
// is never stored in clear: it is wrapped under a key derived (HKDF-SHA256) from the server
// secret AND the raw bearer token, with the grant id and the token kind as domain separation.
// Redis only holds token hashes, so a copy of Redis plus the server secret still cannot open a
// grant without a live token; revoking a grant deletes the ciphertexts themselves.
// One exception, short-lived by design: a secret the browser hands to an existing grant waits
// under a server-secret key until the client's next request (sealPendingSecret below).
// The server secrets are the shared list of lib/connections/sealed-cookie.ts.

export type TokenKind = "code" | "access" | "refresh"

const TOKEN_PREFIX: Record<TokenKind | "client", string> = {
  code: "acmc_",
  access: "acma_",
  refresh: "acmr_",
  client: "mcpc_",
}

export function newToken(kind: TokenKind | "client", random: (size: number) => Buffer = randomBytes): string {
  return `${TOKEN_PREFIX[kind]}${random(32).toString("base64url")}`
}

export function newId(random: (size: number) => Buffer = randomBytes): string {
  return random(16).toString("hex")
}

/** The storage key of a token: its SHA-256. The token itself is never stored. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(`agentic-city:mcp-token:v1:${token}`).digest("hex")
}

export function isTokenOf(kind: TokenKind, value: unknown): value is string {
  return typeof value === "string" && value.startsWith(TOKEN_PREFIX[kind]) && /^[A-Za-z0-9_-]{40,80}$/.test(value)
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/

export function isCodeChallenge(value: unknown): value is string {
  return typeof value === "string" && CHALLENGE.test(value)
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) must equal the challenge. Constant time. */
export function verifyPkce(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== "string" || !VERIFIER.test(verifier)) return false
  const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"))
  const expected = Buffer.from(challenge)
  return computed.length === expected.length && timingSafeEqual(computed, expected)
}

export type Sealed = { iv: string; tag: string; ct: string }

function encrypt(key: Buffer, plain: Buffer, aad: string): Sealed {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(aad, "utf8"))
  const ct = Buffer.concat([cipher.update(plain), cipher.final()])
  return { iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ct: ct.toString("base64url") }
}

function decrypt(key: Buffer, sealed: Sealed, aad: string): Buffer | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64url"))
    decipher.setAAD(Buffer.from(aad, "utf8"))
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"))
    return Buffer.concat([decipher.update(Buffer.from(sealed.ct, "base64url")), decipher.final()])
  } catch {
    return null
  }
}

/** Key-encryption key for one token of one grant: needs both the server secret and the token. */
function tokenKek(secret: string, token: string, grantId: string, kind: TokenKind): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(token, "utf8"), Buffer.from(`agentic-city:mcp-kek-salt:v1:${secret}`, "utf8"), `agentic-city:mcp-grant-wallet:v1:${kind}:${grantId}`, 32))
}

export function newDataKey(): Buffer {
  return randomBytes(32)
}

/** Wraps the grant's data key under one token. */
export function wrapDataKey(dataKey: Buffer, token: string, grantId: string, kind: TokenKind, env: Record<string, string | undefined> = process.env): Sealed {
  const [secret] = serverSecrets(env)
  if (!secret) throw new Error("Set BETTER_AUTH_SECRET (or CONNECTIONS_SECRET) to connect MCP clients.")
  return encrypt(tokenKek(secret, token, grantId, kind), dataKey, `dek:${grantId}:${kind}`)
}

/** Unwraps the data key with the token that was presented. Null when it does not open. */
export function unwrapDataKey(wrapped: Sealed, token: string, grantId: string, kind: TokenKind, env: Record<string, string | undefined> = process.env): Buffer | null {
  for (const secret of serverSecrets(env)) {
    const key = decrypt(tokenKek(secret, token, grantId, kind), wrapped, `dek:${grantId}:${kind}`)
    if (key && key.length === 32) return key
  }
  return null
}

/** What a grant keeps sealed: the agents' wallet seed, and the person's OpenRouter login key. */
export type GrantSecretLabel = "seed" | "openrouter"

function grantSecretAad(label: GrantSecretLabel, grantId: string, bind: string): string {
  // "seed:<grant>:<address>" is the format grants sealed before the label existed; kept as is.
  return `${label}:${grantId}:${bind}`
}

/**
 * Seals one secret of a grant under its data key (AES-256-GCM). The AAD names the label, the
 * grant and `bind` (the wallet address for the seed), so a ciphertext cannot be swapped between
 * grants or between kinds of secret.
 */
export function sealGrantSecret(dataKey: Buffer, bytes: Uint8Array, grantId: string, label: GrantSecretLabel, bind = ""): Sealed {
  return encrypt(dataKey, Buffer.from(bytes), grantSecretAad(label, grantId, bind))
}

/** What can wait for a grant's next request (see sealPendingSecret). */
export type PendingSecretPurpose = "openrouter"

/**
 * Key for a grant's pending secret: HKDF-SHA256 over the server secret alone, with the grant id
 * as domain separation, so one grant's key never opens another grant's record.
 */
function pendingKey(secret: string, grantId: string): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("agentic-city:mcp-pending-salt:v1", "utf8"), `agentic-city:mcp-grant-pending:v1:${grantId}`, 32))
}

function pendingAad(purpose: PendingSecretPurpose, grantId: string): string {
  return `pending:${purpose}:${grantId}`
}

/**
 * Seals a secret the browser hands to an existing grant (today: the person's OpenRouter key,
 * connected after they approved the client). The browser never holds the client's token, so it
 * cannot seal under the grant's data key; this record waits, encrypted (AES-256-GCM) under a key
 * derived from the server secret and the grant id, with an AAD that binds the grant and the
 * purpose. At rest it has the same protection as the sealed OpenRouter cookie it was copied from
 * (the server secret only), and it lives only until the client's next request moves it under the
 * data key (see absorbPendingOpenRouter in lib/mcp/oauth.ts) or its short TTL ends.
 */
export function sealPendingSecret(bytes: Uint8Array, grantId: string, purpose: PendingSecretPurpose, env: Record<string, string | undefined> = process.env): Sealed {
  const [secret] = serverSecrets(env)
  if (!secret) throw new Error("Set BETTER_AUTH_SECRET (or CONNECTIONS_SECRET) to hand secrets to MCP clients.")
  return encrypt(pendingKey(secret, grantId), Buffer.from(bytes), pendingAad(purpose, grantId))
}

/** Opens a pending secret with the current or the previous server secret; null when it does not open. */
export function openPendingSecret(sealed: Sealed, grantId: string, purpose: PendingSecretPurpose, env: Record<string, string | undefined> = process.env): Buffer | null {
  for (const secret of serverSecrets(env)) {
    const plain = decrypt(pendingKey(secret, grantId), sealed, pendingAad(purpose, grantId))
    if (plain) return plain
  }
  return null
}

/** Opens a grant secret; null when it does not open. A seed must be exactly 32 bytes. */
export function openGrantSecret(dataKey: Buffer, sealed: Sealed, grantId: string, label: GrantSecretLabel, bind = ""): Buffer | null {
  const plain = decrypt(dataKey, sealed, grantSecretAad(label, grantId, bind))
  if (!plain) return null
  if (label === "seed" && plain.length !== 32) {
    plain.fill(0)
    return null
  }
  return plain
}
