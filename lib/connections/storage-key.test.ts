import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { CONNECTIONS_STORAGE_KEY } from "@/lib/connections/storage-key"

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : []
  })
}

describe("connections storage key", () => {
  it("keeps the value browsers already saved their team under", () => {
    expect(CONNECTIONS_STORAGE_KEY).toBe("agentic-city:connections:v1")
  })

  it("is defined once, in a client-safe module, and imported everywhere else", () => {
    const root = path.resolve(__dirname, "../..")
    const own = path.join(root, "lib/connections/storage-key.ts")
    expect(readFileSync(own, "utf8")).not.toMatch(/from\s+["']node:/)
    const copies = ["components", "app", "lib"].flatMap((dir) => sourceFiles(path.join(root, dir)))
      .filter((file) => file !== own && readFileSync(file, "utf8").includes(CONNECTIONS_STORAGE_KEY))
    expect(copies.map((file) => path.relative(root, file))).toEqual([])
  })
})
