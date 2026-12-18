import { describe, expect, it } from "vitest"
import nextConfig from "@/next.config.mjs"

type HeaderRule = { source: string; headers: Array<{ key: string; value: string }> }

/** The headers Next sends for a path: every matching rule in order, a later rule overriding an earlier key. */
function headersFor(rules: HeaderRule[], path: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rule of rules) {
    const matches = rule.source === "/(.*)" || (rule.source === "/mcp/:path*" && (path === "/mcp" || path.startsWith("/mcp/")))
    if (!matches) continue
    for (const header of rule.headers) result[header.key.toLowerCase()] = header.value
  }
  return result
}

describe("next.config security headers", () => {
  it("denies framing site-wide, and the MCP pages only add a same-origin referrer policy", async () => {
    const rules = await (nextConfig as { headers: () => Promise<HeaderRule[]> }).headers()
    const site = headersFor(rules, "/")
    expect(site["content-security-policy"]).toBe("frame-ancestors 'none'")
    expect(site["x-frame-options"]).toBe("DENY")
    expect(site["referrer-policy"]).toBe("strict-origin-when-cross-origin")

    // The consent and approval pages: framing denied by the site-wide rule; their URLs carry OAuth
    // state and approval ids, so no referrer leaves the site ("same-origin", not "no-referrer",
    // which would make their own form POSTs send Origin: null).
    for (const path of ["/mcp/authorize", "/mcp/approve"]) {
      const mcp = headersFor(rules, path)
      expect(mcp["content-security-policy"]).toBe("frame-ancestors 'none'")
      expect(mcp["x-frame-options"]).toBe("DENY")
      expect(mcp["referrer-policy"]).toBe("same-origin")
    }

    // The /mcp/:path* rule adds nothing the site-wide rule already sends.
    const mcpRule = rules.find((rule) => rule.source === "/mcp/:path*")
    expect(mcpRule?.headers).toEqual([{ key: "Referrer-Policy", value: "same-origin" }])
  })
})
