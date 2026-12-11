export * as OAuthGrant from "./oauth-grant.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import * as OAuthClient from "./oauth-client.js"
import { statics } from "./schema.js"
import { brand } from "./brand.js"

export const ID = Schema.String.check(Schema.isStartingWith("ogr_")).pipe(
  brand("OAuthGrant.ID"),
  statics((schema) => ({ create: () => schema.make("ogr_" + ascending()) })),
)
export type ID = typeof ID.Type

/**
 * What a grant's access tokens may be presented to. `gateway`: the LLM Gateway and the Tool Gateway. `api`: those
 * and the Protocol API. On the wire this is the OAuth `scope` parameter.
 */
export const Audience = Schema.Literals(["gateway", "api"])
export type Audience = typeof Audience.Type

/** Secret-free OAuth grant summary for self-service review. */
export const Info = Schema.Struct({
  id: ID,
  clientID: OAuthClient.ID,
  clientName: Schema.String,
  audience: Audience,
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
  /** Absolute refresh-token expiry fixed at issuance; rotation does not extend it. */
  expiresAt: Schema.DateTimeUtc,
})
/** Secret-free OAuth grant summary for self-service review. */
export interface Info extends Schema.Schema.Type<typeof Info> {}
