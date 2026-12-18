import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { createCipheriv } from "node:crypto"
import { serverSecrets } from "@/lib/connections/sealed-cookie"
import {
  isCodeChallenge,
  isTokenOf,
  newDataKey,
  newToken,
  openGrantSecret,
  openPendingSecret,
  sealGrantSecret,
  sealPendingSecret,
  tokenHash,
  unwrapDataKey,
  verifyPkce,
  wrapDataKey,
} from "@/lib/mcp/crypto"

const GRANT = "f".repeat(32)

describe("MCP crypto", () => {
  const env = { ...process.env }
  beforeEach(() => {
    delete process.env.CONNECTIONS_SECRET
    delete process.env.CONNECTIONS_SECRET_PREVIOUS
    process.env.BETTER_AUTH_SECRET = "mcp-crypto-secret"
  })
  afterEach(() => {
    process.env = { ...env }
  })

  it("makes prefixed opaque tokens and stores only their hash", () => {
    const access = newToken("access")
    expect(isTokenOf("access", access)).toBe(true)
    expect(isTokenOf("refresh", access)).toBe(false)
    expect(isTokenOf("code", "acmc_short")).toBe(false)
    expect(isTokenOf("access", 42)).toBe(false)
    expect(tokenHash(access)).toMatch(/^[0-9a-f]{64}$/)
    expect(tokenHash(access)).not.toContain(access)
    expect(newToken("client")).toMatch(/^mcpc_/)
  })

  it("verifies PKCE S256 and nothing else", () => {
    const verifier = "a".repeat(43)
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    expect(isCodeChallenge(challenge)).toBe(true)
    expect(isCodeChallenge("plain")).toBe(false)
    expect(verifyPkce(verifier, challenge)).toBe(true)
    expect(verifyPkce("b".repeat(43), challenge)).toBe(false)
    expect(verifyPkce(verifier.slice(0, 20), challenge)).toBe(false) // too short a verifier
    expect(verifyPkce(undefined, challenge)).toBe(false)
    expect(verifyPkce(verifier, verifier)).toBe(false) // a "plain" challenge does not pass
  })

  it("wraps the data key under a token: needs that token, that grant and that kind", () => {
    const key = newDataKey()
    const token = newToken("access")
    const wrapped = wrapDataKey(key, token, GRANT, "access")
    expect(unwrapDataKey(wrapped, token, GRANT, "access")?.equals(key)).toBe(true)
    expect(unwrapDataKey(wrapped, newToken("access"), GRANT, "access")).toBeNull()
    expect(unwrapDataKey(wrapped, token, "e".repeat(32), "access")).toBeNull()
    expect(unwrapDataKey(wrapped, token, GRANT, "refresh")).toBeNull()
    expect(unwrapDataKey({ ...wrapped, ct: Buffer.from("tampered").toString("base64url") }, token, GRANT, "access")).toBeNull()
  })

  it("needs the server secret too, and still opens after a rotation", () => {
    const key = newDataKey()
    const token = newToken("refresh")
    const wrapped = wrapDataKey(key, token, GRANT, "refresh")
    process.env.BETTER_AUTH_SECRET = "another-secret"
    expect(unwrapDataKey(wrapped, token, GRANT, "refresh")).toBeNull()
    process.env.CONNECTIONS_SECRET_PREVIOUS = "mcp-crypto-secret"
    expect(unwrapDataKey(wrapped, token, GRANT, "refresh")?.equals(key)).toBe(true)
    expect(serverSecrets()).toEqual(["another-secret", "mcp-crypto-secret"])
  })

  it("refuses to wrap without a server secret", () => {
    delete process.env.BETTER_AUTH_SECRET
    expect(() => wrapDataKey(newDataKey(), newToken("code"), GRANT, "code")).toThrow(/BETTER_AUTH_SECRET/)
  })

  it("seals the seed bound to the grant and address", () => {
    const key = newDataKey()
    const seed = new Uint8Array(32).fill(7)
    const sealed = sealGrantSecret(key, seed, GRANT, "seed", "Addr1")
    expect(Array.from(openGrantSecret(key, sealed, GRANT, "seed", "Addr1") ?? [])).toEqual(Array.from(seed))
    expect(openGrantSecret(key, sealed, GRANT, "seed", "Addr2")).toBeNull()
    expect(openGrantSecret(key, sealed, "e".repeat(32), "seed", "Addr1")).toBeNull()
    expect(openGrantSecret(newDataKey(), sealed, GRANT, "seed", "Addr1")).toBeNull()
    // A ciphertext of one label never opens as another.
    expect(openGrantSecret(key, sealed, GRANT, "openrouter", "Addr1")).toBeNull()
    // A "seed" that is not 32 bytes is refused even when it decrypts.
    expect(openGrantSecret(key, sealGrantSecret(key, new Uint8Array(31), GRANT, "seed", "Addr1"), GRANT, "seed", "Addr1")).toBeNull()
  })

  it("opens seeds sealed in the format used before the labels existed", () => {
    // Grants created before sealGrantSecret used AAD "seed:<grant>:<address>"; they must still open.
    const key = newDataKey()
    const seed = Buffer.alloc(32, 9)
    const iv = Buffer.alloc(12, 1)
    const cipher = createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(Buffer.from(`seed:${GRANT}:Addr1`, "utf8"))
    const ct = Buffer.concat([cipher.update(seed), cipher.final()])
    const legacy = { iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ct: ct.toString("base64url") }
    expect(openGrantSecret(key, legacy, GRANT, "seed", "Addr1")?.equals(seed)).toBe(true)
  })

  it("seals the person's OpenRouter key under the grant's data key, bound to the grant", () => {
    const key = newDataKey()
    const sealed = sealGrantSecret(key, Buffer.from("sk-or-v1-person-key", "utf8"), GRANT, "openrouter")
    expect(sealed.ct).not.toContain("person")
    expect(openGrantSecret(key, sealed, GRANT, "openrouter")?.toString("utf8")).toBe("sk-or-v1-person-key")
    expect(openGrantSecret(key, sealed, "e".repeat(32), "openrouter")).toBeNull()
    expect(openGrantSecret(newDataKey(), sealed, GRANT, "openrouter")).toBeNull()
    expect(openGrantSecret(key, sealed, GRANT, "seed")).toBeNull()
  })

  describe("pending secrets (an OpenRouter key handed to a grant after consent)", () => {
    const KEY = "sk-or-v1-handed-later"

    it("round-trips under the server secret, bound to the grant", () => {
      const sealed = sealPendingSecret(Buffer.from(KEY, "utf8"), GRANT, "openrouter")
      expect(JSON.stringify(sealed)).not.toContain("handed")
      expect(openPendingSecret(sealed, GRANT, "openrouter")?.toString("utf8")).toBe(KEY)
      // Another grant's key (HKDF info) and AAD: it never opens there.
      expect(openPendingSecret(sealed, "e".repeat(32), "openrouter")).toBeNull()
      expect(openPendingSecret({ ...sealed, ct: Buffer.from("tampered").toString("base64url") }, GRANT, "openrouter")).toBeNull()
    })

    it("the AAD binds the purpose: same key, other purpose, does not open", () => {
      const sealed = sealPendingSecret(Buffer.from(KEY, "utf8"), GRANT, "openrouter")
      // The derived key depends only on the server secret and the grant, so this isolates the AAD.
      expect(openPendingSecret(sealed, GRANT, "seed" as "openrouter")).toBeNull()
      const other = sealPendingSecret(Buffer.from(KEY, "utf8"), GRANT, "other" as "openrouter")
      expect(openPendingSecret(other, GRANT, "openrouter")).toBeNull()
    })

    it("is not interchangeable with a grant's sealed secrets", () => {
      const dataKey = newDataKey()
      const inGrant = sealGrantSecret(dataKey, Buffer.from(KEY, "utf8"), GRANT, "openrouter")
      expect(openPendingSecret(inGrant, GRANT, "openrouter")).toBeNull()
      expect(openGrantSecret(dataKey, sealPendingSecret(Buffer.from(KEY, "utf8"), GRANT, "openrouter"), GRANT, "openrouter")).toBeNull()
    })

    it("needs the server secret, opens after a rotation, and refuses to seal without one", () => {
      const sealed = sealPendingSecret(Buffer.from(KEY, "utf8"), GRANT, "openrouter")
      process.env.BETTER_AUTH_SECRET = "another-secret"
      expect(openPendingSecret(sealed, GRANT, "openrouter")).toBeNull()
      process.env.CONNECTIONS_SECRET_PREVIOUS = "mcp-crypto-secret"
      expect(openPendingSecret(sealed, GRANT, "openrouter")?.toString("utf8")).toBe(KEY)
      delete process.env.BETTER_AUTH_SECRET
      delete process.env.CONNECTIONS_SECRET_PREVIOUS
      expect(() => sealPendingSecret(Buffer.from(KEY, "utf8"), GRANT, "openrouter")).toThrow(/BETTER_AUTH_SECRET/)
    })
  })
})
