/**
 * Anthropic Messages requests for Claude on Amazon Bedrock, sent through InvokeModel.
 *
 * InvokeModel takes the Anthropic Messages body almost unchanged, so caller fields such as cache
 * breakpoints, thinking, effort and signed thinking blocks reach the model without a translation.
 * The differences are handled here: the version and betas move into the body, fields Bedrock does
 * not accept are dropped (and named, so callers can see what was removed), and the streamed reply
 * arrives as AWS event-stream frames that become Anthropic server-sent events.
 */
export * as Bedrock from "./bedrock.js"

import { bedrockFoundation } from "@bymorning/core/catalog/region"
import { EventStreamCodec } from "@smithy/eventstream-codec"

/** The request version Bedrock InvokeModel reads for Claude, in the body. */
export const version = "bedrock-2023-05-31"

/** Reply header naming the request fields the gateway dropped before sending. */
export const droppedHeader = "x-bymorning-dropped-fields"

/**
 * Betas Bedrock InvokeModel accepts for Claude. Bedrock refuses a request that names any other
 * beta, so the rest are dropped. Extend this list as Bedrock adds betas.
 */
export const betas: ReadonlySet<string> = new Set([
  "compact-2026-01-12",
  "compact-2026-09-04",
  "computer-use-2025-01-24",
  "computer-use-2025-11-24",
  "context-1m-2025-08-07",
  "context-management-2025-06-27",
  "effort-2025-11-24",
  "interleaved-thinking-2025-05-14",
  "mid-conversation-output-config-2026-07-01",
  "mid-conversation-system-clear-at-2026-08-21",
  "thinking-binding-controls-2026-08-01",
  "thinking-display-updates-2026-08-18",
  "token-efficient-tools-2025-02-19",
  "tool-search-tool-2025-10-19",
])

/** Top-level fields Bedrock does not accept: request routing, server-side fallback, and hosted agent features. */
const unsupported = ["fallbacks", "inference_geo", "mcp_servers", "container", "service_tier", "speed"] as const

/** Tools that Anthropic runs on its own servers; Bedrock offers none of them. */
const serverTool = (type: unknown) =>
  typeof type === "string" && (/^(web_search|web_fetch|code_execution|advisor)_/.test(type) || type === "mcp_toolset")

/** Prompt caching allows at most this many breakpoints per request. */
const maximumBreakpoints = 4

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** Cache breakpoints already present on tools, system blocks and message content blocks. */
const breakpoints = (body: Json) => {
  const marked = (block: unknown) => isRecord(block) && block.cache_control !== undefined
  const blocks = (content: unknown) => (Array.isArray(content) ? content.filter(marked).length : 0)
  const tools = Array.isArray(body.tools) ? body.tools.filter(marked).length : 0
  const messages = Array.isArray(body.messages)
    ? body.messages.reduce((sum: number, message) => sum + (isRecord(message) ? blocks(message.content) : 0), 0)
    : 0
  return tools + blocks(body.system) + messages
}

/**
 * Bedrock has no automatic caching (a top-level `cache_control`). Automatic caching marks the last
 * cacheable block, so place that breakpoint explicitly on the last message's last block instead.
 * Returns false when there is no room or no block to mark.
 */
const placeAutomaticBreakpoint = (body: Json, cache: unknown): boolean => {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const last = messages.at(-1)
  if (!isRecord(last) || breakpoints(body) >= maximumBreakpoints) return false
  const content =
    typeof last.content === "string" ? [{ type: "text", text: last.content }] : Array.isArray(last.content) ? last.content : []
  const target = content.at(-1)
  if (!isRecord(target)) return false
  if (target.cache_control !== undefined) return true
  body.messages = [...messages.slice(0, -1), { ...last, content: [...content.slice(0, -1), { ...target, cache_control: cache }] }]
  return true
}

/** One caller request prepared for InvokeModel. */
export interface Prepared {
  readonly body: Json
  /** Dropped fields: top-level names, `tools.<name>`, and `anthropic-beta.<beta>`. */
  readonly dropped: ReadonlyArray<string>
}

/**
 * Prepare a caller's Anthropic Messages body for InvokeModel. `requested` is the caller's
 * `anthropic-beta` header, comma-separated, merged with any `anthropic_beta` in the body.
 */
export const prepare = (caller: Json, requested: string | undefined): Prepared => {
  const { model: _model, stream: _stream, anthropic_version: _version, anthropic_beta, cache_control, ...rest } = caller
  const body: Json = { anthropic_version: version, ...rest }
  const dropped: string[] = []
  for (const name of unsupported)
    if (name in body) {
      delete body[name]
      dropped.push(name)
    }
  if (cache_control !== undefined && !placeAutomaticBreakpoint(body, cache_control)) dropped.push("cache_control")
  if (Array.isArray(body.tools)) {
    const tools = body.tools.filter((tool) => {
      if (!isRecord(tool) || !serverTool(tool.type)) return true
      dropped.push(`tools.${typeof tool.name === "string" ? tool.name : String(tool.type)}`)
      return false
    })
    if (tools.length > 0) body.tools = tools
    else {
      delete body.tools
      delete body.tool_choice
    }
  }
  const names = [
    ...(requested ?? "").split(","),
    ...(Array.isArray(anthropic_beta) ? anthropic_beta.filter((beta) => typeof beta === "string") : []),
  ]
    .map((beta) => beta.trim())
    .filter((beta, index, all) => beta.length > 0 && all.indexOf(beta) === index)
  const accepted = names.filter((beta) => betas.has(beta))
  for (const beta of names) if (!betas.has(beta)) dropped.push(`anthropic-beta.${beta}`)
  if (accepted.length > 0) body.anthropic_beta = accepted
  return { body, dropped }
}

/** InvokeModel URL for one Bedrock model. */
export const url = (baseURL: string, apiID: string, stream: boolean) =>
  `${baseURL.replace(/\/$/, "")}/model/${encodeURIComponent(apiID)}/${stream ? "invoke-with-response-stream" : "invoke"}`

/** CountTokens URL for one Bedrock model. CountTokens refuses inference profile IDs, so it names the foundation model. */
export const countURL = (baseURL: string, apiID: string) =>
  `${baseURL.replace(/\/$/, "")}/model/${encodeURIComponent(bedrockFoundation(apiID))}/count-tokens`

/**
 * CountTokens request for a prepared body. Bedrock checks the body as InvokeModel would, which
 * requires `max_tokens`; count_tokens callers send none, so the smallest valid value is added.
 * The body is a blob member, which the Bedrock JSON protocol carries as base64.
 */
export const countRequest = (body: Json) => {
  const thinking = body.thinking
  const budget =
    isRecord(thinking) && thinking.type === "enabled" && typeof thinking.budget_tokens === "number"
      ? thinking.budget_tokens
      : 0
  const invoke = body.max_tokens === undefined ? { ...body, max_tokens: budget + 1 } : body
  return { input: { invokeModel: { body: Buffer.from(JSON.stringify(invoke)).toString("base64") } } }
}

/** The Anthropic count_tokens reply for a Bedrock CountTokens reply, or undefined when it has no count. */
export const countReply = (text: string): { readonly input_tokens: number } | undefined => {
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed) && Number.isSafeInteger(parsed.inputTokens) && (parsed.inputTokens as number) >= 0)
      return { input_tokens: parsed.inputTokens as number }
  } catch {
    // Not JSON: no count.
  }
  return undefined
}

/** Anthropic error type for an HTTP status, as the Messages API reports it. */
export const errorType = (code: number) =>
  code === 400
    ? "invalid_request_error"
    : code === 401
      ? "authentication_error"
      : code === 403
        ? "permission_error"
        : code === 404
          ? "not_found_error"
          : code === 413
            ? "request_too_large"
            : code === 429
              ? "rate_limit_error"
              : code === 503 || code === 529
                ? "overloaded_error"
                : code >= 500
                  ? "api_error"
                  : "invalid_request_error"

/** Bedrock exception names in event streams, by the Anthropic error type they correspond to. */
const exceptionType = (name: string) =>
  /throttling/i.test(name)
    ? "rate_limit_error"
    : /validation/i.test(name)
      ? "invalid_request_error"
      : /accessDenied/i.test(name)
        ? "permission_error"
        : /serviceUnavailable|modelNotReady/i.test(name)
          ? "overloaded_error"
          : "api_error"

/** The `message` of a Bedrock error body, which is `{ "message": "..." }`. */
const messageOf = (text: string): string => {
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed) && typeof parsed.message === "string") return parsed.message
  } catch {
    // Not JSON: report the text itself.
  }
  return text
}

/** A Bedrock error reply rewritten as an Anthropic error body, so Anthropic clients can read it. */
export const error = (status: number, text: string) => ({
  type: "error",
  error: { type: errorType(status), message: messageOf(text) || "Amazon Bedrock refused the request" },
})

/** One Anthropic server-sent event, decoded from a Bedrock frame. */
export interface Event {
  readonly event: string
  readonly data: string
}

const utf8 = new TextDecoder()
const codec = new EventStreamCodec(
  (bytes) => utf8.decode(bytes),
  (text) => new TextEncoder().encode(text),
)

/** Frames past this size are refused rather than buffered. */
const maximumFrameBytes = 16 * 1024 * 1024

/** The reply stream could not be decoded. */
export class DecodeError extends Error {}

/** The Anthropic event a Bedrock `chunk` payload carries, base64 JSON in `bytes`. */
const chunk = (payload: string): Event => {
  const outer: unknown = JSON.parse(payload)
  if (!isRecord(outer) || typeof outer.bytes !== "string") throw new DecodeError("Bedrock chunk has no bytes")
  const inner: unknown = JSON.parse(utf8.decode(Uint8Array.from(atob(outer.bytes), (c) => c.charCodeAt(0))))
  if (!isRecord(inner) || typeof inner.type !== "string") throw new DecodeError("Bedrock chunk is not an Anthropic event")
  // Bedrock adds its own metrics to the last event; Anthropic clients do not expect the field.
  const { "amazon-bedrock-invocationMetrics": _metrics, ...event } = inner
  return { event: inner.type, data: JSON.stringify(event) }
}

/**
 * Decode AWS event-stream frames into Anthropic events. Push network bytes as they arrive; each
 * call returns the events that completed. A Bedrock exception becomes an Anthropic `error` event.
 * Call `end` when the stream closes; it throws when a partial frame remains.
 */
export const decoder = () => {
  let buffer = new Uint8Array(0)
  const push = (bytes: Uint8Array): Event[] => {
    const next = new Uint8Array(buffer.length + bytes.length)
    next.set(buffer)
    next.set(bytes, buffer.length)
    buffer = next
    const events: Event[] = []
    while (buffer.length >= 4) {
      const length = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, false)
      if (length > maximumFrameBytes) throw new DecodeError("Bedrock frame exceeded the size limit")
      if (buffer.length < length) break
      const frame = codec.decode(buffer.subarray(0, length))
      buffer = buffer.slice(length)
      const kind = frame.headers[":message-type"]?.value
      const payload = utf8.decode(frame.body)
      if (kind === "event" && frame.headers[":event-type"]?.value === "chunk") events.push(chunk(payload))
      else if (kind === "exception" || kind === "error") {
        const name = frame.headers[kind === "error" ? ":error-code" : ":exception-type"]?.value
        const message =
          kind === "error" ? frame.headers[":error-message"]?.value : messageOf(payload) || undefined
        events.push({
          event: "error",
          data: JSON.stringify({
            type: "error",
            error: {
              type: exceptionType(typeof name === "string" ? name : ""),
              message: typeof message === "string" ? message : "Amazon Bedrock stream failed",
            },
          }),
        })
      }
    }
    return events
  }
  const end = () => {
    if (buffer.length > 0) throw new DecodeError("Bedrock stream ended inside a frame")
  }
  return { push, end }
}
