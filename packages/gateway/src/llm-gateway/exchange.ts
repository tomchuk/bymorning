import type { LLMGateway } from "@bymorning/schema/llm-gateway"
import { AI, ai } from "@opencode/ai/effect"
import { Tokens } from "@bymorning/schema/usage"
import type { Principal } from "@bymorning/schema/usage"
import type { Workspace } from "@bymorning/schema/workspace"
import { Context, Effect, Layer, Option, Redacted, Schema, type Scope, Stream } from "effect"
import { Sse } from "./sse.js"
import { Headers, HttpClient, HttpClientRequest } from "effect/http"
import type { ModelResolver } from "@bymorning/core/model-resolver"
import { Usage } from "@bymorning/core/usage"
import type { Reply } from "../llm-gateway.js"
import {
  modelFailure,
  StreamError,
  UnavailableError,
  UpstreamError,
  type DeniedError,
  type InputError,
} from "./failure.js"
import { adapters } from "./protocol.js"
import type { Plugin } from "@bymorning/core/plugin"
import { RequestExecutor } from "@opencode/ai/route"
import { Bedrock } from "./bedrock.js"
import { Translation } from "./translation/exchange.js"
import { Output } from "./translation/output.js"
import { Message } from "@opencode/ai"

const maximumEventBytes = 16 * 1024 * 1024

/** Provider usage JSON is untrusted; counts outside the Tokens schema are treated as unobserved. */
const isTokens = Schema.is(Tokens)

/** Private Provider exchange input. */
export interface Input {
  readonly request: LLMGateway.Request
  readonly headers: Headers.Headers
  readonly destination: ModelResolver.Native
  readonly workspaceID: Workspace.ID
  /** Caller principal authenticated at the edge; the usage row is attributed to it. */
  readonly principal: Principal
  readonly endpointID: string
  readonly publicModel: string
  readonly requestID: string
  readonly invocation: Plugin.Hooks.Invocation
  /** Edge-supplied settlement of the priced cost. */
  readonly settle: (amount: number) => Effect.Effect<void>
}

/** An Anthropic Messages request for Claude on Amazon Bedrock, sent through InvokeModel. */
export interface BedrockInput extends Omit<Input, "destination"> {
  readonly destination: ModelResolver.Resolved
}

/** One Anthropic Messages token count. No inference runs, so nothing is recorded or settled. */
export interface CountInput {
  readonly body: LLMGateway.Body
  readonly headers: Headers.Headers
  readonly target:
    | { readonly type: "bedrock"; readonly destination: ModelResolver.Resolved }
    | { readonly type: "native"; readonly destination: ModelResolver.Native }
  readonly endpointID: string
  readonly requestID: string
}

/** One Routing judge inference: a short, tool-free, non-streamed completion. */
export interface JudgeInput {
  readonly destination: ModelResolver.Resolved
  readonly system: string
  readonly prompt: string
}

/** Private Provider exchange authority. */
export interface Interface {
  /** Run one Routing judge inference and report its text and observed tokens. */
  readonly judge: (
    input: JudgeInput,
  ) => Effect.Effect<{ readonly text: string; readonly tokens?: Tokens }, UpstreamError>
  readonly translate: (
    input: Translation.Input,
  ) => Effect.Effect<Reply, UpstreamError | InputError | DeniedError | UnavailableError, Usage.Service | Scope.Scope>
  readonly invoke: (
    input: Input,
  ) => Effect.Effect<Reply, UpstreamError | DeniedError | UnavailableError, Usage.Service | Scope.Scope>
  readonly bedrock: (
    input: BedrockInput,
  ) => Effect.Effect<Reply, UpstreamError | DeniedError | UnavailableError, Usage.Service | Scope.Scope>
  readonly count: (input: CountInput) => Effect.Effect<Reply, UpstreamError | UnavailableError>
}

/** Private Provider exchange authority. */
export class Service extends Context.Service<Service, Interface>()("@bymorning/gateway/LLMGateway/Exchange") {}

/** Provider exchange implementation over the selected HTTP adapter. */
export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const translate = yield* Translation.make
    const client = yield* AI.Service
    return Service.of({
      judge: Effect.fn("LLMGateway.Exchange.judge")(function* (input) {
        let text = ""
        let usage: Parameters<typeof Output.tokens>[0]
        yield* client
          .stream(
            ai.request({
              model: input.destination.runtimeModel,
              system: input.system,
              messages: [Message.user(input.prompt)],
              toolChoice: "none",
            }),
            { http: (outgoing, handler) => input.destination.authentication(outgoing, handler) },
          )
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "text-delta") text += event.text
                if ((event.type === "step-finish" || event.type === "finish") && event.usage !== undefined)
                  usage = event.usage
              }),
            ),
            // Keep the real error for fallback logs, as invoke does; typed AI errors carry the
            // upstream status and response text, never the injected destination credentials.
            Effect.mapError((cause) => new UpstreamError({ phase: "read", cause })),
          )
        const tokens = Output.tokens(usage)
        return tokens === undefined ? { text } : { text, tokens }
      }),
      translate,
      bedrock: Effect.fn("LLMGateway.Exchange.bedrock")(function* (input) {
        const usage = yield* Usage.Service
        const runtime = yield* Effect.context<Usage.Service>()
        const model = input.destination.selection.info
        const baseURL = input.destination.runtimeModel.route.endpoint.baseURL
        if (baseURL === undefined) return yield* new UnavailableError({ reason: "Provider execution unavailable" })
        const prepared = Bedrock.prepare(input.request.body, input.headers["anthropic-beta"])
        const request = HttpClientRequest.post(Bedrock.url(baseURL, model.apiID, input.request.stream)).pipe(
          HttpClientRequest.setHeader("accept", input.request.stream ? "application/vnd.amazon.eventstream" : "application/json"),
          HttpClientRequest.bodyUint8Array(new TextEncoder().encode(JSON.stringify(prepared.body)), "application/json"),
        )
        const upstream = yield* input.destination
          .authentication(request, (signed) => http.execute(signed))
          .pipe(Effect.mapError((cause) => new UpstreamError({ phase: "connect", cause })))
        const status = upstream.status
        const headers = Headers.fromInput({
          "content-type": input.request.stream && status >= 200 && status < 300 ? "text/event-stream" : "application/json",
          "cache-control": "no-store",
          "x-bymorning-endpoint-id": input.endpointID,
          "x-bymorning-upstream-model-id": model.apiID,
          "x-bymorning-request-id": input.requestID,
          ...(prepared.dropped.length > 0 ? { [Bedrock.droppedHeader]: prepared.dropped.join(", ") } : {}),
        })
        const text = (bytes: string) => new TextEncoder().encode(bytes)
        if (status < 200 || status >= 300) {
          const reply = yield* upstream.text.pipe(Effect.mapError((cause) => new UpstreamError({ phase: "read", cause })))
          return { status, headers, body: Stream.make(text(JSON.stringify(Bedrock.error(status, reply)))) }
        }
        const record = recorder(usage, input, model)
        const adapter = adapters["anthropic-messages"]
        if (!input.request.stream) {
          const reply = yield* upstream.text.pipe(Effect.mapError((cause) => new UpstreamError({ phase: "read", cause })))
          const json = Option.getOrUndefined(Option.liftThrowable((value: string): unknown => JSON.parse(value))(reply))
          yield* record(json === undefined ? undefined : adapter.usage(json))
          return { status, headers, body: Stream.make(text(reply)) }
        }
        const decoder = Bedrock.decoder()
        const observed = adapter.parser()
        const frames = (events: ReadonlyArray<Bedrock.Event>) =>
          events.map((event) => {
            observed.parse(event)
            return text(`event: ${event.event}\ndata: ${event.data}\n\n`)
          })
        const completion = Effect.gen(function* () {
          yield* Effect.try({ try: () => decoder.end(), catch: (cause) => new StreamError({ cause }) })
          yield* record(observed.retrieve())
        })
        return {
          status,
          headers,
          body: upstream.stream.pipe(
            Stream.mapError((cause) => new StreamError({ cause })),
            Stream.mapEffect((bytes) =>
              Effect.try({ try: () => frames(decoder.push(bytes)), catch: (cause) => new StreamError({ cause }) }),
            ),
            Stream.flatMap(Stream.fromIterable),
            Stream.concat(
              Stream.fromEffect(completion).pipe(
                Stream.drain,
                Stream.mapError((cause) => (cause instanceof StreamError ? cause : new StreamError({ cause }))),
              ),
            ),
            Stream.provideContext(runtime),
          ),
        }
      }),
      count: Effect.fn("LLMGateway.Exchange.count")(function* (input) {
        const encoder = new TextEncoder()
        const read = (response: { readonly text: Effect.Effect<string, unknown> }) =>
          response.text.pipe(Effect.mapError((cause) => new UpstreamError({ phase: "read", cause })))
        if (input.target.type === "native") {
          const destination = input.target.destination
          const { stream: _stream, ...body } = input.body
          const request = yield* HttpClientRequest.bodyJson(
            HttpClientRequest.setHeaders(
              HttpClientRequest.post(`${destination.baseURL.toString().replace(/\/$/, "")}/messages/count_tokens`),
              nativeHeaders(input.headers, destination, "anthropic-messages"),
            ),
            { ...body, model: destination.model.apiID },
          ).pipe(Effect.mapError((cause) => new UpstreamError({ phase: "connect", cause })))
          const upstream = yield* http
            .execute(request)
            .pipe(Effect.mapError((cause) => new UpstreamError({ phase: "connect", cause })))
          const text = redact(yield* read(upstream), Object.values(Redacted.value(destination.headers)))
          return {
            status: upstream.status,
            headers: responseHeaders(upstream.headers, input.endpointID, destination.model.apiID, input.requestID),
            body: Stream.make(encoder.encode(text)),
          }
        }
        const destination = input.target.destination
        const baseURL = destination.runtimeModel.route.endpoint.baseURL
        if (baseURL === undefined) return yield* new UnavailableError({ reason: "Provider execution unavailable" })
        const apiID = destination.selection.info.apiID
        const prepared = Bedrock.prepare(input.body, input.headers["anthropic-beta"])
        const request = HttpClientRequest.post(Bedrock.countURL(baseURL, apiID)).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
          HttpClientRequest.bodyUint8Array(
            encoder.encode(JSON.stringify(Bedrock.countRequest(prepared.body))),
            "application/json",
          ),
        )
        const upstream = yield* destination
          .authentication(request, (signed) => http.execute(signed))
          .pipe(Effect.mapError((cause) => new UpstreamError({ phase: "connect", cause })))
        const text = yield* read(upstream)
        const counted = upstream.status >= 200 && upstream.status < 300 ? Bedrock.countReply(text) : undefined
        const status = counted !== undefined ? 200 : upstream.status >= 200 && upstream.status < 300 ? 502 : upstream.status
        return {
          status,
          headers: Headers.fromInput({
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-bymorning-endpoint-id": input.endpointID,
            "x-bymorning-upstream-model-id": apiID,
            "x-bymorning-request-id": input.requestID,
            ...(prepared.dropped.length > 0 ? { [Bedrock.droppedHeader]: prepared.dropped.join(", ") } : {}),
          }),
          body: Stream.make(
            encoder.encode(
              JSON.stringify(
                counted ??
                  Bedrock.error(status, status === 502 ? "Amazon Bedrock returned no token count" : text),
              ),
            ),
          ),
        }
      }),
      invoke: Effect.fn("LLMGateway.Exchange.invoke")(function* (input) {
        const usage = yield* Usage.Service
        const runtime = yield* Effect.context<Usage.Service>()
        const adapter = adapters[input.request.protocol]
        const url = adapter.url(
          input.destination.baseURL.toString().replace(/\/$/, ""),
          input.destination.model.apiID,
          input.request.stream,
        )
        const headers = nativeHeaders(input.headers, input.destination, input.request.protocol)
        const request = yield* HttpClientRequest.bodyJson(
          HttpClientRequest.setHeaders(HttpClientRequest.post(url), headers),
          adapter.rewrite(
            { ...input.destination.defaults, ...input.request.body },
            input.destination.model.apiID,
            input.request.stream,
          ),
        ).pipe(Effect.mapError((cause) => new UpstreamError({ phase: "connect", cause })))
        const upstream = yield* http
          .execute(request)
          .pipe(Effect.mapError((cause) => new UpstreamError({ phase: "connect", cause })))
        const requestID = input.requestID
        const credentials = Object.values(Redacted.value(input.destination.headers))
        const status = upstream.status
        const replyHeaders = responseHeaders(
          upstream.headers,
          input.endpointID,
          input.destination.model.apiID,
          requestID,
        )
        if (status < 200 || status >= 300) {
          // Reflected Provider error bodies are untrusted caller text and must
          // not disclose the injected destination credentials.
          const text = yield* upstream.text.pipe(
            Effect.mapError((cause) => new UpstreamError({ phase: "read", cause })),
          )
          return {
            status,
            headers: replyHeaders,
            body: Stream.make(new TextEncoder().encode(redact(text, credentials))),
          }
        }

        const record = recorder(usage, input, input.destination.model)

        if (!input.request.stream) {
          const text = yield* upstream.text.pipe(
            Effect.mapError((cause) => new UpstreamError({ phase: "read", cause })),
          )
          const json = Option.getOrUndefined(Option.liftThrowable((value: string): unknown => JSON.parse(value))(text))
          yield* record(json === undefined ? undefined : adapter.usage(json))
          return {
            status,
            headers: replyHeaders,
            body: Stream.make(new TextEncoder().encode(redact(text, credentials))),
          }
        }

        const adapterUsage = adapter.parser()
        const parser = Sse.makeParser((event) => {
          if (event._tag === "Event") adapterUsage.parse(event)
        })
        const decoder = new TextDecoder()
        const encoder = new TextEncoder()
        let buffer = ""
        const forwarded = upstream.stream.pipe(
          Stream.tap((bytes) =>
            Effect.suspend(() => {
              const text = decoder.decode(bytes, { stream: true })
              buffer += text
              const parts = buffer.split(/\r\n\r\n|\n\n|\r\r/)
              buffer = parts.pop() ?? ""
              // Sse.makeParser buffers decoded UTF-16 code units. Bound that buffer as
              // well as the original byte contract; the code-unit check is conservative
              // for UTF-8 and prevents an unbounded parser buffer for ASCII input.
              if (encoder.encode(buffer).byteLength > maximumEventBytes || buffer.length > maximumEventBytes)
                return Effect.fail(new StreamError({ cause: new Error("Provider SSE event exceeded the size limit") }))
              parser.feed(text)
              return Effect.void
            }),
          ),
          Stream.mapError((cause) => (cause instanceof StreamError ? cause : new StreamError({ cause }))),
        )
        const completion = Effect.gen(function* () {
          const tail = decoder.decode()
          buffer += tail
          parser.feed(tail)
          if (encoder.encode(buffer).byteLength > maximumEventBytes || buffer.length > maximumEventBytes)
            return yield* new StreamError({ cause: new Error("Provider SSE event exceeded the size limit") })
          // Complete a final unterminated event for usage observation without changing forwarded bytes.
          if (buffer.length > 0) parser.feed("\n\n")
          yield* record(adapterUsage.retrieve())
        })
        return {
          status,
          headers: replyHeaders,
          body: forwarded.pipe(
            Stream.concat(
              Stream.fromEffect(completion).pipe(
                Stream.drain,
                Stream.mapError((cause) => (cause instanceof StreamError ? cause : new StreamError({ cause }))),
              ),
            ),
            Stream.provideContext(runtime),
          ),
        }
      }),
    })
  }),
).pipe(Layer.provide(Layer.fresh(AI.layer.pipe(Layer.provide(RequestExecutor.layer)))))

/**
 * Record one invocation's observed usage once: price it, settle the cost, and report it to plugins.
 * Usage outside the Tokens schema is untrusted Provider data and is treated as unobserved.
 */
const recorder = (
  usage: Usage.Interface,
  input: Omit<Input, "destination">,
  selection: ModelResolver.Native["model"],
) => {
  let recorded = false
  return Effect.fn("LLMGateway.Exchange.record")(function* (observed: Tokens | undefined) {
    if (recorded) return
    recorded = true
    const tokens = observed !== undefined && isTokens(observed) ? observed : undefined
    if (tokens === undefined) return
    const { cost } = yield* usage
      .record({
        requestID: input.requestID,
        model: input.publicModel,
        endpointID: input.endpointID,
        upstreamModel: selection.apiID,
        selection,
        tokens,
        occurredAt: new Date(yield* Effect.sync(Date.now)),
        principal: input.principal,
      })
      .pipe(Effect.mapError(() => new UnavailableError({ reason: "Usage persistence unavailable" })))
    yield* input.settle(cost)
    yield* input.invocation.usage(Object.freeze({ ...tokens })).pipe(Effect.mapError(modelFailure))
  })
}

const responseHeaders = (upstream: Headers.Headers, endpointID: string, model: string, requestID: string) => {
  let headers = Headers.empty
  for (const name of ["content-type", "cache-control"]) {
    const value = upstream[name]
    if (value !== undefined) headers = Headers.set(headers, name, value)
  }
  return Headers.fromInput({
    ...headers,
    "x-bymorning-endpoint-id": endpointID,
    "x-bymorning-upstream-model-id": model,
    "x-bymorning-request-id": requestID,
  })
}

/** Caller headers for a native Provider request: caller credentials removed, the destination's injected. */
const nativeHeaders = (caller: Headers.Headers, destination: ModelResolver.Native, protocol: LLMGateway.Protocol) => {
  let headers = Headers.removeMany(caller, [
    "host",
    "content-length",
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-goog-api-key",
    "cookie",
  ])
  for (const [name, value] of Object.entries(Redacted.value(destination.headers)))
    headers = Headers.set(headers, name, value)
  if (protocol === "anthropic-messages" && headers["anthropic-version"] === undefined)
    headers = Headers.set(headers, "anthropic-version", "2023-06-01")
  return headers
}

export * as Exchange from "./exchange.js"

/**
 * Replace injected destination credential values inside reflected Provider
 * text. Victim bytes stay truthful in Provider format; only our secrets are
 * removed. Streaming bodies cannot be redacted without breaking the tested
 * byte-forwarding contract, so callers see Provider bytes live.
 */
const redact = (text: string, credentials: ReadonlyArray<string>): string => {
  let redacted = text
  for (const credential of credentials)
    if (credential.length > 0 && redacted.includes(credential)) redacted = redacted.replaceAll(credential, "[redacted]")
  return redacted
}
