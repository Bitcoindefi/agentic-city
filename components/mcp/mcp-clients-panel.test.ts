import { describe, expect, it } from "vitest"
import { ownerLabel } from "@/components/mcp/mcp-clients-panel"

describe("ownerLabel", () => {
  it("says 'your Google account' only for the viewer's own account", () => {
    expect(ownerLabel({ google: true, thisBrowser: true }, true)).toBe("Tu cuenta de Google")
    expect(ownerLabel({ google: true, thisBrowser: false }, true)).toBe("Tu cuenta de Google · otro dispositivo")
  })

  it("never claims another account's grant is the viewer's", () => {
    expect(ownerLabel({ google: false, otherAccount: true, thisBrowser: true }, true)).toBe("Otra cuenta de Google · aprobado en este navegador")
    expect(ownerLabel({ google: false, otherAccount: true, thisBrowser: true }, false)).toBe("Cuenta de Google · aprobado en este navegador")
  })

  it("labels browser-only grants, and answers from servers without owners", () => {
    expect(ownerLabel({ google: false, otherAccount: false, thisBrowser: true }, true)).toBe("Solo este navegador")
    expect(ownerLabel({}, false)).toBe("Solo este navegador")
  })
})
