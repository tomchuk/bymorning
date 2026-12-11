export * as OAuthClient from "./oauth-client.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { statics } from "./schema.js"
import { brand } from "./brand.js"

export const ID = Schema.String.check(Schema.isStartingWith("ocl_")).pipe(
  brand("OAuthClient.ID"),
  statics((schema) => ({ create: () => schema.make("ocl_" + ascending()) })),
)
export type ID = typeof ID.Type

/**
 * A Configured Client: an OAuth client the installation declares, with a fixed client ID. Only a Configured Client
 * may request the `api` Audience. Loopback redirect URIs (`http://127.0.0.1/...`, `http://[::1]/...`) match any port.
 */
export const Configured = Schema.Struct({
  id: ID,
  name: Schema.NonEmptyString,
  redirectUris: Schema.NonEmptyArray(Schema.String),
})
export interface Configured extends Schema.Schema.Type<typeof Configured> {}
