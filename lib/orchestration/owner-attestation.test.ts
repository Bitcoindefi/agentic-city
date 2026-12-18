import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  OWNER_HEADER,
  attestedTaskText,
  ownerAttestationHeaders,
  signOwnerAttestation,
  verifyOwnerAttestation,
} from "@/lib/orchestration/owner-attestation"

const OWNER = "0123456789abcdef0123"
const NOW = 1_800_000_000_000

describe("owner attestation", () => {
  const env = { ...process.env }
  beforeEach(() => {
    delete process.env.CONNECTIONS_SECRET
    delete process.env.CONNECTIONS_SECRET_PREVIOUS
    process.env.BETTER_AUTH_SECRET = "owner-attestation-secret"
  })
  afterEach(() => {
    process.env = { ...env }
  })

  it("vouches for the owner of one agent, task and rail, for 300 seconds", () => {
    const header = signOwnerAttestation({ agentId: "researcher", task: "hola", ownerTag: OWNER, rail: "solana" }, NOW)
    expect(header).toMatch(new RegExp(`^v1\\.\\d+\\.${OWNER}\\.[A-Za-z0-9_-]{43}$`))
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "hola", rail: "solana" }, NOW)).toEqual({ ownerTag: OWNER })
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "hola", rail: "solana" }, NOW + 300_000)).toEqual({ ownerTag: OWNER })
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "hola", rail: "solana" }, NOW + 301_000)).toBeNull()
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "hola", rail: "solana" }, NOW - 301_000)).toBeNull()
  })

  it("does not hold for another agent, task or rail, or a swapped owner", () => {
    const header = signOwnerAttestation({ agentId: "researcher", task: "hola", ownerTag: OWNER, rail: "solana" }, NOW)
    expect(verifyOwnerAttestation(header, { agentId: "writer", task: "hola", rail: "solana" }, NOW)).toBeNull()
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "chau", rail: "solana" }, NOW)).toBeNull()
    expect(verifyOwnerAttestation(header, { agentId: "researcher", task: "hola", rail: "arc" }, NOW)).toBeNull()
    expect(verifyOwnerAttestation(header.replace(OWNER, "1123456789abcdef0123"), { agentId: "researcher", task: "hola", rail: "solana" }, NOW)).toBeNull()
    expect(verifyOwnerAttestation(null, { agentId: "researcher", task: "hola", rail: "solana" }, NOW)).toBeNull()
    expect(verifyOwnerAttestation("garbage", { agentId: "researcher", task: "hola", rail: "solana" }, NOW)).toBeNull()
  })

  it("only this server's secret signs it, and a rotated secret still verifies", () => {
    const header = signOwnerAttestation({ agentId: "a", task: "t", ownerTag: OWNER, rail: "arc" }, NOW)
    process.env.BETTER_AUTH_SECRET = "another-secret"
    expect(verifyOwnerAttestation(header, { agentId: "a", task: "t", rail: "arc" }, NOW)).toBeNull()
    process.env.CONNECTIONS_SECRET_PREVIOUS = "owner-attestation-secret"
    expect(verifyOwnerAttestation(header, { agentId: "a", task: "t", rail: "arc" }, NOW)).toEqual({ ownerTag: OWNER })
    delete process.env.BETTER_AUTH_SECRET
    delete process.env.CONNECTIONS_SECRET_PREVIOUS
    expect(() => signOwnerAttestation({ agentId: "a", task: "t", ownerTag: OWNER, rail: "solana" })).toThrow(/BETTER_AUTH_SECRET/)
    expect(ownerAttestationHeaders({ agentId: "a", task: "t", ownerTag: OWNER, rail: "solana" })).toEqual({})
  })

  it("signs no owner for a missing or malformed tag", () => {
    for (const ownerTag of [null, undefined, "not-a-tag"]) {
      const header = signOwnerAttestation({ agentId: "a", task: "t", ownerTag, rail: "solana" }, NOW)
      expect(header).toContain(".-.")
      expect(verifyOwnerAttestation(header, { agentId: "a", task: "t", rail: "solana" }, NOW)).toEqual({ ownerTag: null })
    }
  })

  it("signs the task as the task route will read it (first 2000 chars, trimmed)", () => {
    const long = `  ${"x".repeat(2100)}`
    expect(attestedTaskText(long)).toBe(long.slice(0, 2000).trim())
    const headers = ownerAttestationHeaders({ agentId: "a", task: "  hola  ", ownerTag: OWNER, rail: "solana" }, NOW)
    expect(verifyOwnerAttestation(headers[OWNER_HEADER], { agentId: "a", task: "hola", rail: "solana" }, NOW)).toEqual({ ownerTag: OWNER })
  })
})
