import { describe, expect, test } from "vitest"
import { audience, redirectMatches } from "./oauth.js"

describe("redirectMatches", () => {
  test("matches a registered redirect exactly", () => {
    expect(redirectMatches("https://app.example/callback", "https://app.example/callback")).toBe(true)
    expect(redirectMatches("https://app.example/callback", "https://app.example/callback/")).toBe(false)
    expect(redirectMatches("https://app.example/callback", "https://app.example:8443/callback")).toBe(false)
  })

  test("lets a loopback IP redirect use any port, and nothing else (RFC 8252 section 7.3)", () => {
    expect(redirectMatches("http://127.0.0.1/callback", "http://127.0.0.1:49152/callback")).toBe(true)
    expect(redirectMatches("http://127.0.0.1:33418/callback", "http://127.0.0.1:49152/callback")).toBe(true)
    expect(redirectMatches("http://[::1]/callback", "http://[::1]:49152/callback")).toBe(true)
    expect(redirectMatches("http://127.0.0.1/callback", "http://127.0.0.1:49152/other")).toBe(false)
    expect(redirectMatches("http://127.0.0.1/callback", "http://127.0.0.1:49152/callback?x=1")).toBe(false)
    expect(redirectMatches("http://127.0.0.1/callback", "http://[::1]:49152/callback")).toBe(false)
  })

  test("does not extend the port rule to hostnames or https", () => {
    expect(redirectMatches("http://localhost/callback", "http://localhost:49152/callback")).toBe(false)
    expect(redirectMatches("https://127.0.0.1/callback", "https://127.0.0.1:49152/callback")).toBe(false)
    expect(redirectMatches("http://127.0.0.1/callback", "http://127.0.0.1.attacker.example:80/callback")).toBe(false)
  })
})

describe("audience", () => {
  test("asks for the Protocol API only when the scope names api", () => {
    expect(audience("api")).toBe("api")
    expect(audience("gateway api")).toBe("api")
    expect(audience(undefined)).toBe("gateway")
    expect(audience("")).toBe("gateway")
    expect(audience("openid mcp")).toBe("gateway")
    expect(audience("apis")).toBe("gateway")
  })
})
