/**
 * OAuth access tokens on the Protocol API. A token's Audience is fixed at consent: `gateway` (LLM and Tool
 * Gateways) for any client, `api` (also the Protocol API) only for a Configured Client the installation declares.
 * A bearer request acts as the grant's member in the grant's Workspace and nowhere else, and never reaches the
 * Account routes or the Key and Credential routes. Each test carries a stable [SEC-OAUTH-API-nn] identifier for
 * compliance reports.
 */
import { Auth } from "@bymorning/schema/auth"
import { OAuthAuthorization } from "@bymorning/schema/oauth-authorization"
import { OAuthClient } from "@bymorning/schema/oauth-client"
import type { Workspace } from "@bymorning/schema/workspace"
import { OAuth } from "@bymorning/core/oauth"
import { Effect } from "effect"
import { createHash, randomBytes } from "node:crypto"
import { expect, test } from "vitest"
import { TestApp } from "../../src/application.js"
import { Chat } from "../../src/scenario/chat.js"

const evening = {
  id: OAuthClient.ID.make("ocl_evening"),
  name: "evening",
  redirectUris: ["http://127.0.0.1/callback"],
} as const satisfies OAuthClient.Configured

interface Grant {
  readonly clientID: string
  readonly accessToken: string
  readonly refreshToken: string
  readonly scope: string
}

/** The authorize redirect: the consent request ID, or the OAuth error sent back to the client. */
const authorize = async (
  app: TestApp.Interface,
  input: { clientID: string; redirectURI: string; challenge: string; scope?: string },
) => {
  const url = new URL("/oauth/authorize", app.origin)
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: input.clientID,
    redirect_uri: input.redirectURI,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    state: "fixture",
    ...(input.scope === undefined ? {} : { scope: input.scope }),
  }).toString()
  const response = await fetch(url, { redirect: "manual" })
  if (response.status !== 302) throw new Error(`OAuth authorize answered ${response.status}`)
  const location = new URL(response.headers.get("location")!)
  return { requestID: location.searchParams.get("request"), error: location.searchParams.get("error") }
}

/** One grant through the public flow: optional registration, authorize, consent as the signed-in member, exchange. */
const grant = (
  app: TestApp.Interface,
  input: { workspaceID: Workspace.ID; clientID?: string; redirectURI?: string; scope?: string },
) =>
  Effect.tryPromise(async (): Promise<Grant> => {
    const redirectURI = input.redirectURI ?? "http://127.0.0.1/callback"
    const clientID =
      input.clientID ??
      (
        (await (
          await fetch(new URL("/oauth/register", app.origin), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ redirect_uris: [redirectURI], client_name: "Registered fixture" }),
          })
        ).json()) as { client_id: string }
      ).client_id
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const { requestID } = await authorize(app, { clientID, redirectURI, challenge, ...input })
    if (requestID === null) throw new Error("OAuth authorize did not issue a request")
    const approval = await app.client["api.oauth"].approve({
      requestID: OAuthAuthorization.ID.make(requestID),
      workspaceID: input.workspaceID,
    })
    const code = new URL(approval.url).searchParams.get("code")!
    const exchange = await fetch(new URL("/oauth/token", app.origin), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: clientID,
        redirect_uri: redirectURI,
      }),
    })
    if (exchange.status !== 200) throw new Error(`OAuth code exchange failed: ${exchange.status}`)
    const tokens = (await exchange.json()) as { access_token: string; refresh_token: string; scope: string }
    return { clientID, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, scope: tokens.scope }
  })

/** A Protocol API request carrying only the bearer token: no cookie, no Origin, as a native client sends it. */
const api = (app: TestApp.Interface, token: string, path: string, init: RequestInit = {}) =>
  fetch(new URL(path, app.origin), {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  })

const run = <A, E>(effect: Effect.Effect<A, E, import("effect").Scope.Scope>, signal: AbortSignal) =>
  Effect.runPromise(effect.pipe(Effect.scoped), { signal })

test("[SEC-OAUTH-API-01] only a Configured Client may ask for the api scope; other tokens stay on the Gateways", async ({
  signal,
}) => {
  await run(
    Effect.gen(function* () {
      const app = yield* TestApp.make({ oauthClients: [evening] })
      const owner = yield* app.login()
      const refused = yield* Effect.tryPromise(async () => {
        const registration = await fetch(new URL("/oauth/register", app.origin), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ redirect_uris: ["http://127.0.0.1/callback"], client_name: "evening" }),
        })
        const { client_id } = (await registration.json()) as { client_id: string }
        return authorize(app, {
          clientID: client_id,
          redirectURI: "http://127.0.0.1/callback",
          challenge: "x".repeat(43),
          scope: "api",
        })
      })
      expect(refused).toEqual({ requestID: null, error: "invalid_scope" })

      // A registered client that asks for nothing, or for scopes ByMorning does not define, gets the Gateways only.
      const registered = yield* grant(app, { workspaceID: owner.properties.workspaceID, scope: "openid mcp" })
      expect(registered.scope).toBe("gateway")
      const response = yield* Effect.promise(() => api(app, registered.accessToken, "/api/session"))
      expect(response.status).toBe(401)
    }),
    signal,
  )
}, 90_000)

test("[SEC-OAUTH-API-02] a Configured Client's token drives Sessions without a cookie or Origin, on any loopback port", async ({
  signal,
}) => {
  await run(
    Effect.gen(function* () {
      const app = yield* TestApp.make({ oauthClients: [evening] })
      const data = yield* Chat.make(app)
      const workspaceID = data.owner.properties.workspaceID
      // Registered as http://127.0.0.1/callback; a native client listens on whatever port it got (RFC 8252 7.3).
      const tokens = yield* grant(app, {
        workspaceID,
        clientID: evening.id,
        redirectURI: "http://127.0.0.1:49152/callback",
        scope: "api",
      })
      expect(tokens.scope).toBe("gateway api")

      const consent = yield* Effect.tryPromise(async () => {
        const { requestID } = await authorize(app, {
          clientID: evening.id,
          redirectURI: "http://127.0.0.1:50000/callback",
          challenge: "y".repeat(43),
          scope: "api",
        })
        return app.client["api.oauth"].request.get({ id: OAuthAuthorization.ID.make(requestID!) })
      })
      expect(consent).toMatchObject({ clientName: "evening", audience: "api", configured: true })

      // An unsafe method with no Origin header: the cookie path's forgery defense does not apply to a bearer token.
      const created = yield* Effect.promise(async () => {
        const response = await api(app, tokens.accessToken, "/api/session", {
          method: "POST",
          body: JSON.stringify({ projectID: data.project.id, model: Chat.model }),
        })
        return { status: response.status, body: (await response.json()) as { id: string } }
      })
      expect(created.status).toBe(201)

      const listed = yield* Effect.promise(async () => {
        const response = await api(app, tokens.accessToken, "/api/session")
        return (await response.json()) as { data: ReadonlyArray<{ id: string }> }
      })
      expect(listed.data.map((session) => session.id)).toEqual(
        expect.arrayContaining([data.session.id, created.body.id]),
      )
      const read = yield* Effect.promise(() => api(app, tokens.accessToken, `/api/session/${data.session.id}`))
      expect(read.status).toBe(200)

      // Both credentials at once is ambiguous and refused, whichever one is valid.
      const both = yield* Effect.promise(() =>
        api(app, tokens.accessToken, "/api/session", {
          // The Login Session cookie name depends on the cookie policy (secure or loopback); send both.
          headers: { cookie: "__Host-bm_auth=unused; bm_local_auth=unused" },
        }),
      )
      expect(both.status).toBe(401)
    }),
    signal,
  )
}, 90_000)

test("[SEC-OAUTH-API-03] a bearer token never reaches Account, installation, Key, or Credential routes", async ({
  signal,
}) => {
  await run(
    Effect.gen(function* () {
      const app = yield* TestApp.make({ oauthClients: [evening] })
      const owner = yield* app.login()
      const tokens = yield* grant(app, {
        workspaceID: owner.properties.workspaceID,
        clientID: evening.id,
        scope: "api",
      })
      const statuses = yield* Effect.promise(() =>
        Promise.all(
          [
            ["GET", "/api/account"],
            ["GET", "/api/account/grants"],
            ["GET", "/api/workspaces"],
            ["GET", "/api/installation/self"],
            ["GET", "/api/service-account"],
            ["POST", "/api/service-account"],
            ["DELETE", "/api/credential/crd_00000000000000000000000000"],
          ].map(async ([method, path]) => {
            const response = await api(app, tokens.accessToken, path!, {
              method: method!,
              ...(method === "POST" ? { body: JSON.stringify({ name: "minted" }) } : {}),
            })
            return [path, method, response.status]
          }),
        ),
      )
      for (const [path, method, status] of statuses)
        expect({ path, method, status }).toEqual({ path, method, status: 401 })
    }),
    signal,
  )
}, 90_000)

test("[SEC-OAUTH-API-04] a bearer token reaches only its grant's Workspace, even where its member belongs to others", async ({
  signal,
}) => {
  await run(
    Effect.gen(function* () {
      const app = yield* TestApp.make({ oauthClients: [evening] })
      const data = yield* Chat.make(app)
      const home = data.owner.properties.workspaceID
      // A second account provisions its own Workspace and invites the owner into it.
      const other = app.clientFor()
      const second = yield* app.login(other, {
        subject: Auth.Sub.make("test-member"),
        email: Auth.Email.make("member@bymorning.ai"),
      })
      const elsewhere = second.properties.workspaceID
      expect(elsewhere).not.toBe(home)
      yield* Effect.tryPromise(() =>
        other.user.invite({ workspace: elsewhere, email: Auth.Email.make("owner@bymorning.ai"), role: "member" }),
      )
      // The owner's browser session reaches both Workspaces.
      yield* Effect.tryPromise(() => app.client.session.list({ workspace: elsewhere }))

      // A grant for the second Workspace: its token must not reach the owner's home Workspace.
      const tokens = yield* grant(app, { workspaceID: elsewhere, clientID: evening.id, scope: "api" })
      const selected = yield* Effect.promise(() => api(app, tokens.accessToken, `/api/session?workspace=${home}`))
      expect(selected.status).toBe(401)
      // A persisted Session is bound by its own row, not by a selector, and is refused too.
      const persisted = yield* Effect.promise(() => api(app, tokens.accessToken, `/api/session/${data.session.id}`))
      expect(persisted.status).toBe(401)
      // With no selector, the request lands in the grant's Workspace.
      const own = yield* Effect.promise(async () => {
        const response = await api(app, tokens.accessToken, "/api/session")
        return { status: response.status, body: (await response.json()) as { data: ReadonlyArray<{ id: string }> } }
      })
      expect(own.status).toBe(200)
      expect(own.body.data.map((session) => session.id)).not.toContain(data.session.id)
    }),
    signal,
  )
}, 90_000)

test("[SEC-OAUTH-API-05] removing a Configured Client from the installation withdraws its API access", async ({
  signal,
}) => {
  await run(
    Effect.gen(function* () {
      const app = yield* TestApp.make({ oauthClients: [evening] })
      const owner = yield* app.login()
      const tokens = yield* grant(app, {
        workspaceID: owner.properties.workspaceID,
        clientID: evening.id,
        scope: "api",
      })
      expect((yield* Effect.promise(() => api(app, tokens.accessToken, "/api/session"))).status).toBe(200)

      yield* app.process(OAuth.Service.use((oauth) => oauth.configure([])))
      expect((yield* Effect.promise(() => api(app, tokens.accessToken, "/api/session"))).status).toBe(401)
      const refreshed = yield* Effect.promise(async () => {
        const response = await fetch(new URL("/oauth/token", app.origin), {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: tokens.refreshToken,
            client_id: evening.id,
          }),
        })
        return (await response.json()) as { scope: string }
      })
      // The grant itself survives on the Gateways; only the API audience is gone.
      expect(refreshed.scope).toBe("gateway")
    }),
    signal,
  )
}, 90_000)
