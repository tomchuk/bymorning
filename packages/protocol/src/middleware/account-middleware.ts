import { AccountActor } from "@bymorning/schema/actor"
import { Auth } from "@bymorning/schema/auth"
import type { OAuthGrant } from "@bymorning/schema/oauth-grant"
import type { Workspace } from "@bymorning/schema/workspace"
import { Context } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"
import { ServiceUnavailableError, UnauthorizedError } from "../errors.js"

/** Validated Account identity for the current browser request. */
export class CurrentAccount extends Context.Service<CurrentAccount, AccountActor>()(
  "@bymorning/protocol/CurrentAccount",
) {}

/**
 * The authenticated Login Session behind the current browser request. Undefined
 * only where an edge authenticates an Account without a cookie session.
 */
export const CurrentSession = Context.Reference<Auth.Session | undefined>("@bymorning/protocol/CurrentSession", {
  defaultValue: () => undefined,
})

/** Browser Account cookie declaration. */
export const accountCookieSecurity = HttpApiSecurity.apiKey({ in: "cookie", key: "__Host-bm_auth" })

/** Portable browser Account authentication contract. */
export class AccountMiddleware extends HttpApiMiddleware.Service<AccountMiddleware, { provides: CurrentAccount }>()(
  "@bymorning/protocol/AccountMiddleware",
  {
    security: { cookie: accountCookieSecurity },
    error: [UnauthorizedError, ServiceUnavailableError],
  },
) {}

/**
 * The OAuth grant behind a bearer-authenticated request. A grant belongs to one Workspace membership, so a bearer
 * request reaches only that Workspace. Undefined for cookie requests.
 */
export const CurrentGrant = Context.Reference<
  { readonly grantID: OAuthGrant.ID; readonly workspaceID: Workspace.ID } | undefined
>("@bymorning/protocol/CurrentGrant", { defaultValue: () => undefined })

/** OAuth access token with the `api` Audience, as `Authorization: Bearer`. */
export const bearerSecurity = HttpApiSecurity.bearer

/**
 * Account authentication for Workspace routes: the browser Login Session cookie, or an OAuth access token with the
 * `api` Audience (which also provides `CurrentGrant`). A request presenting both is refused.
 */
export class CallerMiddleware extends HttpApiMiddleware.Service<CallerMiddleware, { provides: CurrentAccount }>()(
  "@bymorning/protocol/CallerMiddleware",
  {
    security: { cookie: accountCookieSecurity, bearer: bearerSecurity },
    error: [UnauthorizedError, ServiceUnavailableError],
  },
) {}
