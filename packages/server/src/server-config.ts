import { AuthProvider } from "@bymorning/schema/auth-provider"
import { OAuthClient } from "@bymorning/schema/oauth-client"
import { Config, ConfigProvider, Effect, Option, Schema } from "effect"

const origin = (protocols: ReadonlyArray<string>) =>
  Schema.URL.pipe(
    Schema.check(
      Schema.makeFilter(
        (url) =>
          protocols.includes(url.protocol) &&
          url.username === "" &&
          url.password === "" &&
          url.pathname === "/" &&
          url.search === "" &&
          url.hash === "",
        { expected: `an origin using ${protocols.join(" or ")}` },
      ),
    ),
  )

const displayName = {
  google: "Google Workspace",
  okta: "Okta",
  microsoft: "Microsoft Entra",
  auth0: "Auth0",
  ping: "Ping",
  custom: "Custom",
} as const satisfies Record<AuthProvider.Kind, string>

const authNames = {
  issuer: "AUTH_ISSUER",
  clientID: "AUTH_CLIENT_ID",
  clientSecret: "AUTH_CLIENT_SECRET",
  kind: "AUTH_PROVIDER",
  domains: "AUTH_EMAIL_DOMAINS",
} as const

/**
 * The host Auth Provider seed: every AUTH_* setting or none. A partial set is an error, never a silent "no seed"
 * (Effect 4.1's `Config.option` would read any missing setting as absence).
 */
const auth = Config.all({
  issuer: Config.option(Config.String(authNames.issuer)),
  clientID: Config.option(Config.String(authNames.clientID)),
  clientSecret: Config.option(Config.String(authNames.clientSecret)),
  kind: Config.option(Config.String(authNames.kind)),
  domains: Config.option(Config.String(authNames.domains)),
}).pipe(
  Config.mapEffect((values) => {
    const missing = (Object.keys(authNames) as Array<keyof typeof authNames>).filter((key) => Option.isNone(values[key]))
    if (missing.length === Object.keys(authNames).length) return Effect.succeed(Option.none<AuthProvider.Seed>())
    if (
      Option.isNone(values.issuer) ||
      Option.isNone(values.clientID) ||
      Option.isNone(values.clientSecret) ||
      Option.isNone(values.kind) ||
      Option.isNone(values.domains)
    )
      return Effect.fail(
        new Config.ConfigError(
          new ConfigProvider.SourceError({
            message: `Incomplete Auth Provider seed: set ${missing.map((key) => authNames[key]).join(", ")} or none of AUTH_*`,
          }),
        ),
      )
    return Schema.decodeUnknownEffect(AuthProvider.Seed)({
      issuer: values.issuer.value,
      clientID: values.clientID.value,
      clientSecret: values.clientSecret.value,
      kind: values.kind.value,
      domains: values.domains.value.split(","),
      displayName: displayName[values.kind.value as keyof typeof displayName] ?? "Custom",
    }).pipe(
      Effect.map(Option.some),
      Effect.mapError((cause) => new Config.ConfigError(cause)),
    )
  }),
)

/**
 * The installation's Configured Clients: a JSON array of `{ "id": "ocl_...", "name": "...", "redirectUris": [...] }`.
 * Unset means none, and boot demotes any client configured before.
 */
const oauthClients = Config.schema(
  Schema.fromJsonString(Schema.Array(OAuthClient.Configured)),
  "OAUTH_CLIENTS",
).pipe(Config.withDefault([]))

/** Deployment origin, optional Auth Provider seed, and Configured Clients owned by the Server composition root. */
export const serverConfig = Config.all({
  appOrigin: Config.schema(origin(["http:", "https:"]), "APP_ORIGIN"),
  auth,
  oauthClients,
}).pipe(
  Config.map(({ appOrigin, auth, oauthClients }): {
    readonly appOrigin: URL
    readonly auth?: AuthProvider.Seed
    readonly oauthClients: ReadonlyArray<OAuthClient.Configured>
  } => (Option.isSome(auth) ? { appOrigin, auth: auth.value, oauthClients } : { appOrigin, oauthClients })),
)
