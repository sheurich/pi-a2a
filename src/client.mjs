/**
 * Minimal A2A (Agent-to-Agent) client built on Node's global `fetch`.
 *
 * Implements Agent Card discovery, JSON-RPC 2.0 `message/send`, `message/stream`
 * (Server-Sent Events), `tasks/get`, and `tasks/cancel` with no external
 * dependencies.
 *
 * Security defaults:
 * - Only `https:` origins are accepted, except `http://127.0.0.1`, `http://localhost`,
 *   and `http://[::1]` for local development and tests.
 * - Redirects are never followed (`redirect: "error"`), so credentials cannot be
 *   replayed to a different origin.
 * - Response bodies are byte-capped (64 KiB for Agent Cards, 4 MiB for RPC/SSE).
 * - Error messages never include outbound header values.
 */

import { createHash } from "node:crypto";

export const AGENT_CARD_PATH = "/.well-known/agent.json";
export const AGENT_CARD_V1_PATH = "/.well-known/agent-card.json";
export const AGENT_DIRECTORY_PATH = "/a2a";
export const MAX_AGENT_CARD_BYTES = 64 * 1024;
export const MAX_RPC_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_SSE_BYTES = 4 * 1024 * 1024;
export const MAX_SSE_FRAMES = 2048;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const FILES_PATH = "/files";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_STREAM_TIMEOUT_MS = 600_000;
export const MAX_TIMEOUT_MS = 3_600_000;

/**
 * Normalizes and validates an optional timeout in milliseconds.
 *
 * @template {number | undefined} T
 * @param {number | string | null | undefined} value
 * @param {T} fallback
 * @returns {number | T}
 */
export function normalizeTimeoutMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  let num;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    if (!/^\d+$/.test(trimmed)) {
      throw new A2AError(`Invalid timeout_ms: expected an integer between 1 and ${MAX_TIMEOUT_MS}`);
    }
    num = Number(trimmed);
  } else if (typeof value === "number") {
    num = value;
  } else {
    throw new A2AError(`Invalid timeout_ms: expected an integer between 1 and ${MAX_TIMEOUT_MS}`);
  }
  if (!Number.isInteger(num) || num < 1 || num > MAX_TIMEOUT_MS) {
    throw new A2AError(`Invalid timeout_ms: expected an integer between 1 and ${MAX_TIMEOUT_MS}`);
  }
  return num;
}

export const PROTOCOL_VERSIONS = Object.freeze(["auto", "0.3", "1.0"]);
export const DEFAULT_PROTOCOL = "auto";
export const A2A_VERSION_HEADER = "a2a-version";

/** Canonical A2A v1.0 JSON-RPC error code mappings (spec §5.4). */
export const A2A_ERROR_CODES = Object.freeze({
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
});

const PROTOCOL_SET = Object.freeze(new Set(PROTOCOL_VERSIONS));

const RPC_METHODS = Object.freeze({
  "0.3": Object.freeze({
    send: "message/send",
    stream: "message/stream",
    getTask: "tasks/get",
    listTasks: "tasks/list",
    subscribeToTask: "tasks/resubscribe",
    cancelTask: "tasks/cancel",
  }),
  "1.0": Object.freeze({
    send: "SendMessage",
    stream: "SendStreamingMessage",
    getTask: "GetTask",
    listTasks: "ListTasks",
    subscribeToTask: "SubscribeToTask",
    cancelTask: "CancelTask",
  }),
});

const V1_TASK_STATES = Object.freeze({
  TASK_STATE_SUBMITTED: "submitted",
  TASK_STATE_WORKING: "working",
  TASK_STATE_INPUT_REQUIRED: "input-required",
  TASK_STATE_COMPLETED: "completed",
  TASK_STATE_CANCELED: "canceled",
  TASK_STATE_FAILED: "failed",
  TASK_STATE_REJECTED: "rejected",
  TASK_STATE_AUTH_REQUIRED: "auth-required",
  TASK_STATE_UNSPECIFIED: "unknown",
});

export const REPLY_WITHHELD = "reply_withheld";

const ENDED_TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const PAUSED_TURN_STATES = new Set(["input-required", "auth-required"]);
const LIVE_STATES = new Set(["submitted", "working"]);
/** @type {Map<string, string>} */
const WIRE_STATUS = new Map(Object.entries(V1_TASK_STATES).filter(([, state]) => state !== "unknown").map(([wire, state]) => [state, wire]));

const endsTurn = (/** @type {string} */ state) => ENDED_TERMINAL_STATES.has(state) || PAUSED_TURN_STATES.has(state);

/** Task states that end a conversation turn (no further events expected). */
export const TERMINAL_STATES = Object.freeze(new Set([...ENDED_TERMINAL_STATES, ...PAUSED_TURN_STATES, REPLY_WITHHELD]));

const LOCAL_HOSTS = Object.freeze(new Set(["127.0.0.1", "localhost", "[::1]", "::1"]));

/**
 * Error raised for transport, protocol, or JSON-RPC failures.
 */
export class A2AError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number | string; status?: number; data?: unknown; reason?: string; taskId?: string; cause?: unknown }} [info]
   */
  constructor(message, info = {}) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
    this.name = "A2AError";
    this.code = info.code;
    this.status = info.status;
    this.data = info.data;
    this.reason = info.reason;
    if (info.taskId !== undefined) this.taskId = info.taskId;
  }
}

/** @internal Distinguishes remote error envelopes even when the code is missing or invalid. */
export class JsonRpcError extends A2AError {}

/** @param {unknown} err */
function isLocalInterruption(err) {
  return err instanceof A2AError && err.status === undefined && (err.reason === "timed_out" || err.reason === "aborted");
}

/**
 * Validates that a base URL is HTTPS (or loopback HTTP) and returns the normalized origin + path.
 *
 * @param {string | URL} baseUrl
 * @returns {URL}
 */
export function assertAllowedBaseUrl(baseUrl) {
  if (baseUrl === undefined || baseUrl === null || baseUrl === "") {
    throw new A2AError("A2A base URL is required (set PI_A2A_URL or pass url)");
  }
  let url;
  try {
    url = new URL(String(baseUrl));
  } catch (cause) {
    throw new A2AError(`Invalid A2A base URL: ${String(baseUrl)}`, { cause });
  }
  if (url.username || url.password) {
    throw new A2AError("A2A base URL must not embed credentials");
  }
  if (url.protocol === "https:") {
    return url;
  }
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) {
    return url;
  }
  throw new A2AError(
    `A2A base URL must use https:// (http:// is only allowed for 127.0.0.1, localhost, or [::1]); got ${url.protocol}//${url.host}`,
  );
}

/**
 * Validates an agent path segment.
 *
 * @param {unknown} agent
 * @returns {string | undefined}
 */
function normalizeAgent(agent) {
  if (agent === undefined || agent === null || agent === "") {
    return undefined;
  }
  const value = String(agent).trim();
  if (!AGENT_NAME_PATTERN.test(value)) {
    throw new A2AError(
      "Agent name must be 1-63 characters of lowercase letters, digits, or '-' and must start with a letter or digit (e.g. planner, researcher, reviewer)",
    );
  }
  return value;
}

/** Valid agent names, e.g. `planner`, `researcher`, `reviewer`. */
export const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/**
 * Validates an optional A2A protocol version (`"auto"`, `"0.3"`, or `"1.0"`).
 * Never echoes raw invalid values in error messages.
 *
 * @param {unknown} value
 * @param {string} [label]
 * @returns {"auto" | "0.3" | "1.0" | undefined}
 */
export function normalizeProtocol(value, label = "protocol") {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new A2AError(`Invalid ${label}: must be one of ${PROTOCOL_VERSIONS.join(", ")}`);
  }
  const trimmed = value.trim();
  if (!PROTOCOL_SET.has(trimmed)) {
    throw new A2AError(`Invalid ${label}: must be one of ${PROTOCOL_VERSIONS.join(", ")}`);
  }
  return /** @type {"auto" | "0.3" | "1.0"} */ (trimmed);
}

/**
 * Normalizes A2A task state strings (both v0.3 lowercase and v1.0 `TASK_STATE_*` enums).
 *
 * @param {unknown} state
 * @returns {string}
 */
export function normalizeTaskState(state) {
  if (typeof state !== "string" || !state) return "unknown";
  if (Object.hasOwn(V1_TASK_STATES, state)) {
    return V1_TASK_STATES[/** @type {keyof typeof V1_TASK_STATES} */ (state)];
  }
  return WIRE_STATUS.has(state) ? state : "unknown";
}

/** Validate an RPC identifier without echoing untrusted input. */
export function assertTaskIdentifier(/** @type {unknown} */ value, /** @type {"taskId" | "contextId"} */ label, restricted = false) {
  if (typeof value !== "string" || !value || value.length > (restricted ? 64 : 256) || /[^A-Za-z0-9._:-]/.test(value)) {
    throw new A2AError(`Invalid or missing ${label}`);
  }
  return value;
}

function optionalTaskIdentifier(/** @type {unknown} */ value, /** @type {"taskId" | "contextId"} */ label, restricted = false) {
  return value === undefined ? undefined : assertTaskIdentifier(value, label, restricted);
}

/**
 * @param {unknown} role
 */
function isAgentRole(role) {
  return role === "agent" || role === "ROLE_AGENT";
}

const REMOTE_PROTOCOL_FALLBACK = Symbol("remoteProtocolFallback");
const TERMINAL_SUBSCRIBE_REFUSAL = Symbol("terminalSubscribeRefusal");
const STREAMING_REFUSAL = Symbol("streamingRefusal");
const STREAMING_REFUSAL_RPC_CODES = new Set([-32601, A2A_ERROR_CODES.UNSUPPORTED_OPERATION]);
const STREAMING_REFUSAL_RPC_STATUSES = new Set([200, 400, 404, 405, 501]);

/**
 * True when a streaming send failed because the server refused the streaming method itself,
 * before processing the message. Only then may a caller resend the message without streaming.
 *
 * The mark is set locally by the streaming send that checked the response against its own
 * request; it is never derived from a remote `reason` or from the error code alone.
 *
 * @param {unknown} err
 */
export function isStreamingRefusal(err) {
  return err instanceof A2AError && /** @type {any} */ (err)[STREAMING_REFUSAL] === true;
}

/**
 * True when a response is a JSON-RPC 2.0 error answering this exact request: `id` equals the
 * request id, an `error` object with a string `message`, no `result`, not a Task, Message, or
 * update payload, on HTTP 200, 400, 404, 405, or 501. Only such an error may mark a streaming
 * refusal or make a blocking or streaming call eligible for protocol fallback; the error code
 * alone never does.
 *
 * @param {number} status
 * @param {unknown} body  Parsed JSON body or SSE frame; `undefined` when the body is not JSON.
 * @param {string} requestId
 */
function isOwnRpcError(status, body, requestId) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const envelope = /** @type {Record<string, any>} */ (body);
  return envelope.jsonrpc === "2.0" && envelope.id === requestId && STREAMING_REFUSAL_RPC_STATUSES.has(status) &&
    !Object.hasOwn(envelope, "result") && unwrapA2aPayload(envelope)?.kind === undefined &&
    Object.hasOwn(envelope, "error") && envelope.error !== null && typeof envelope.error === "object" &&
    typeof envelope.error.message === "string";
}

/**
 * Decides whether a failed streaming send response is a refusal of the streaming method: a
 * JSON-RPC 2.0 error -32601 or -32004 whose `id` equals the request id, with no `result`, on
 * HTTP 200, 400, 404, 405, or 501. An HTTP status alone never is: streaming and blocking sends
 * share one JSON-RPC URL, so a bare 404, 405, 406, 415, or 501 with a non-JSON, empty, or
 * error-less body says nothing about the streaming method in particular.
 *
 * @param {number} status
 * @param {unknown} body  Parsed JSON body or SSE frame; `undefined` when the body is not JSON.
 * @param {string} requestId
 */
function isStreamingRefusalResponse(status, body, requestId) {
  return isOwnRpcError(status, body, requestId) &&
    STREAMING_REFUSAL_RPC_CODES.has(/** @type {{ error: { code?: unknown } }} */ (body).error.code);
}

/**
 * Returns true when an error is a remote JSON-RPC -32601 (Method not found) or
 * -32009 (VersionNotSupportedError) rejection before execution — never an observer/callback
 * exception or an error thrown after stream events were accepted.
 *
 * @param {unknown} err
 */
function isRetryableProtocolFallback(err) {
  return (
    err instanceof A2AError &&
    (err.code === -32601 || err.code === A2A_ERROR_CODES.VERSION_NOT_SUPPORTED) &&
    /** @type {any} */ (err)[REMOTE_PROTOCOL_FALLBACK] === true
  );
}

/**
 * Computes remaining timeout budget in milliseconds from a deadline, throwing a timeout
 * error before starting another network request when the budget is exhausted.
 *
 * @param {number} deadline
 * @param {number} timeoutMs
 */
function remainingTimeoutMs(deadline, timeoutMs) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new A2AError(`A2A request timed out after ${timeoutMs} ms`, { reason: "timed_out" });
  }
  return remaining;
}

/**
 * Snapshots and validates `baseUrl` and optional `pinnedOrigin` into immutable strings
 * so caller mutations to `URL` objects or `options` during an async request cannot
 * redirect a fallback attempt to another host.
 *
 * @param {string | URL | undefined} rawBaseUrl
 * @param {string | URL | undefined} rawPinnedOrigin
 * @returns {{ baseUrl: string; pinnedOrigin: string | undefined }}
 */
function snapshotTarget(rawBaseUrl, rawPinnedOrigin) {
  assertPinnedOrigin(rawBaseUrl, rawPinnedOrigin);
  const baseUrl = assertAllowedBaseUrl(rawBaseUrl).toString();
  const pinnedOrigin =
    rawPinnedOrigin === undefined || rawPinnedOrigin === null || rawPinnedOrigin === ""
      ? undefined
      : new URL(String(rawPinnedOrigin)).origin;
  return { baseUrl, pinnedOrigin };
}

/**
 * Validates a single URL path segment (task id or file name) so it cannot traverse
 * directories or smuggle extra segments, encoded separators, or query strings.
 *
 * @param {unknown} value
 * @param {RegExp} pattern
 * @param {string} label
 * @returns {string}
 */
function assertSegment(value, pattern, label) {
  if (typeof value !== "string" || value === "") {
    throw new A2AError(`${label} is required`);
  }
  if (!pattern.test(value) || value.includes("..")) {
    throw new A2AError(
      `Invalid ${label}: must be a single path segment of letters, digits, '.', '_', '-' (no slashes, '..', or encoded characters)`,
    );
  }
  return value;
}

/**
 * Throws unless `baseUrl` has the same origin as `pinnedOrigin` (when given). Used so
 * credentials resolved for one gateway are never sent to another.
 *
 * @param {string | URL} baseUrl
 * @param {string | URL | undefined} pinnedOrigin
 */
function assertPinnedOrigin(baseUrl, pinnedOrigin) {
  if (pinnedOrigin === undefined || pinnedOrigin === null || pinnedOrigin === "") return;
  const requested = assertAllowedBaseUrl(baseUrl).origin;
  let pinned;
  try {
    pinned = new URL(String(pinnedOrigin)).origin;
  } catch {
    throw new A2AError("Invalid pinned origin");
  }
  if (requested !== pinned) {
    throw new A2AError(`Refusing to send credentials to cross-origin URL ${requested} (pinned origin: ${pinned}).`);
  }
}

/**
 * Builds an absolute URL below the base URL for an optional agent.
 *
 * @param {string | URL} baseUrl
 * @param {string | undefined} agent
 * @param {string} path  Path beginning with "/" (relative to the agent root).
 * @returns {string}
 */
export function buildAgentUrl(baseUrl, agent, path = "") {
  const base = assertAllowedBaseUrl(baseUrl);
  const normalizedAgent = normalizeAgent(agent);
  const basePath = base.pathname.replace(/\/+$/, "");
  const agentPath = normalizedAgent ? `${AGENT_DIRECTORY_PATH}/${encodeURIComponent(normalizedAgent)}` : "";
  const target = new URL(base.toString());
  target.pathname = `${basePath}${agentPath}${path}` || "/";
  target.search = "";
  target.hash = "";
  return target.toString();
}

/**
 * Returns the JSON-RPC endpoint for an agent (the agent root).
 *
 * @param {string | URL} baseUrl
 * @param {string | undefined} agent
 */
export function buildRpcUrl(baseUrl, agent) {
  return buildAgentUrl(baseUrl, agent, "");
}

/**
 * Merges caller headers with defaults, dropping undefined values. Header names are lower-cased.
 *
 * @param {Record<string, string> | undefined} headers
 * @param {Record<string, string>} defaults
 * @returns {Record<string, string>}
 */
function mergeHeaders(headers, defaults) {
  /** @type {Record<string, string>} */
  const merged = {};
  for (const [name, value] of Object.entries(defaults)) {
    merged[name.toLowerCase()] = value;
  }
  if (headers) {
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined || value === null) continue;
      const lower = String(name).trim().toLowerCase();
      if (!lower) continue;
      if (/[\r\n\0]/.test(String(value))) {
        throw new A2AError(`Invalid control characters in header "${lower}" (value redacted)`);
      }
      merged[lower] = String(value);
    }
  }
  return merged;
}

/**
 * Combines an optional caller signal with a timeout.
 *
 * @param {AbortSignal | undefined} signal
 * @param {number} timeoutMs
 * @returns {{ signal: AbortSignal; cleanup: () => void }}
 */
function withTimeout(signal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new A2AError(`A2A request timed out after ${timeoutMs} ms`, { reason: "timed_out" })), timeoutMs);
  const onAbort = () => controller.abort(new A2AError("A2A request aborted", { reason: "aborted", cause: signal?.reason }));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Reads a response body as UTF-8 text, aborting once `maxBytes` is exceeded.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
export async function readBodyCapped(response, maxBytes, signal) {
  return (await readBytesCapped(response, maxBytes, signal)).toString("utf8");
}

/**
 * Reads a response body as bytes, aborting once `maxBytes` is exceeded.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @param {AbortSignal} [signal]
 * @returns {Promise<Buffer>}
 */
export async function readBytesCapped(response, maxBytes, signal) {
  signal?.throwIfAborted();
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new A2AError(`Response body of ${declared} bytes exceeds limit of ${maxBytes} bytes`, {
      status: response.status,
    });
  }
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new A2AError(`Response body exceeds limit of ${maxBytes} bytes`, { status: response.status });
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
    if (total > maxBytes) void response.body.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
}

/**
 * Performs a fetch with redirect:"error", a timeout, and a byte-capped body read.
 *
 * @param {string} url
 * @param {{
 *   method?: string;
 *   headers?: Record<string, string>;
 *   body?: string | Uint8Array;
 *   signal?: AbortSignal;
 *   maxBytes: number;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 *   preserveSendRejectionOnAbort?: boolean;
 * }} options
 * @returns {Promise<{ status: number; headers: Headers; text: string; bytes: Buffer }>}
 */
async function fetchCapped(url, options) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const { signal, cleanup } = withTimeout(options.signal, timeoutMs);
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    signal.throwIfAborted();
    let response;
    try {
      response = await fetchImpl(url, {
        method: options.method ?? "GET",
        headers: options.headers,
        body: options.body,
        redirect: "error",
        signal,
      });
    } catch (cause) {
      if (isLocalInterruption(cause)) throw cause;
      if (signal.aborted && signal.reason instanceof A2AError) throw signal.reason;
      throw new A2AError(`A2A request to ${redactUrl(url)} failed: ${describeCause(cause)}`, { cause });
    }
    // Preserve an already-returned send rejection on caller abort, but keep the original deadline.
    const bodySignal = options.preserveSendRejectionOnAbort && response.status >= 400 && signal.aborted && signal.reason?.reason === "aborted"
      ? AbortSignal.timeout(remainingTimeoutMs(deadline, timeoutMs)) : signal;
    const bytes = await readBytesCapped(response, options.maxBytes, bodySignal).catch((err) => {
      if (bodySignal !== signal && err === bodySignal.reason) {
        throw new A2AError(`A2A request timed out after ${timeoutMs} ms`, { reason: "timed_out" });
      }
      throw err;
    });
    return { status: response.status, headers: response.headers, text: bytes.toString("utf8"), bytes };
  } finally {
    cleanup();
  }
}

/**
 * @param {unknown} cause
 */
function describeCause(cause) {
  if (cause && typeof cause === "object") {
    const err = /** @type {{ message?: string; cause?: { code?: string; message?: string } }} */ (cause);
    const inner = err.cause?.code ?? err.cause?.message;
    return inner ? `${err.message ?? "error"} (${inner})` : (err.message ?? "error");
  }
  return String(cause);
}

/**
 * Strips query/hash so URLs in error messages never carry tokens.
 *
 * @param {string} url
 */
function redactUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[invalid url]";
  }
}

/**
 * @param {string} text
 * @param {number} status
 * @returns {unknown}
 */
function parseJsonBody(text, status) {
  if (!text.trim()) {
    throw new A2AError(`Empty response body (HTTP ${status})`, { status });
  }
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new A2AError(`Response is not valid JSON (HTTP ${status}): ${snippet(text)}`, { status, cause });
  }
}

/**
 * @param {string} text
 */
function snippet(text) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 160 ? `${oneLine.slice(0, 160)}…` : oneLine;
}

/**
 * Generates a JSON-RPC id / message id.
 */
export function newId() {
  return globalThis.crypto.randomUUID();
}

/**
 * Returns true when a JSON-RPC error object (or HTTP status) means the agent withheld its reply.
 *
 * @param {{ status?: number; error?: { data?: unknown } | null }} input
 */
export function isReplyWithheld(input) {
  if (input.status === 502) return true;
  const data = input.error?.data;
  return Boolean(data && typeof data === "object" && /** @type {{ reason?: unknown }} */ (data).reason === REPLY_WITHHELD);
}

/**
 * Builds an A2AError from a JSON-RPC error object.
 *
 * @param {{ code?: number; message?: string; data?: unknown }} error
 * @param {number} [status]
 */
function rpcError(error, status, { allowProtocolFallback = true } = {}) {
  const reason =
    error.data && typeof error.data === "object" && typeof (/** @type {any} */ (error.data).reason) === "string"
      ? /** @type {any} */ (error.data).reason
      : undefined;
  const err = new JsonRpcError(`A2A JSON-RPC error ${error.code ?? "?"}: ${error.message ?? "unknown error"}`, {
    code: error.code,
    data: error.data,
    status,
    reason,
  });
  if (allowProtocolFallback && (error.code === -32601 || error.code === A2A_ERROR_CODES.VERSION_NOT_SUPPORTED)) {
    /** @type {any} */ (err)[REMOTE_PROTOCOL_FALLBACK] = true;
  }
  return err;
}

/**
 * Enforces the authoritative `A2A-Version` HTTP header for the selected wire version
 * after merging caller headers (spec §3.6: `1.0` for v1.0; omitted for v0.3).
 *
 * @param {Record<string, string>} headers
 * @param {"0.3" | "1.0" | undefined} protocolVersion
 * @returns {Record<string, string>}
 */
function applyProtocolVersionHeader(headers, protocolVersion) {
  if (protocolVersion === "1.0") {
    headers[A2A_VERSION_HEADER] = "1.0";
  } else if (protocolVersion === "0.3") {
    delete headers[A2A_VERSION_HEADER];
  }
  return headers;
}

/**
 * Sends a JSON-RPC 2.0 request and returns the `result`.
 *
 * Only send methods classify HTTP 502 as a withheld reply.
 *
 * @param {{
 *   baseUrl: string | URL;
 *   agent?: string;
 *   pinnedOrigin?: string | URL;
 *   protocolVersion?: "0.3" | "1.0";
 *   method: string;
 *   params: unknown;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<unknown>}
 */
export async function rpcCall(options) {
  assertPinnedOrigin(options?.baseUrl, options?.pinnedOrigin);
  const url = buildRpcUrl(options.baseUrl, options.agent);
  const id = newId();
  const body = JSON.stringify({ jsonrpc: "2.0", id, method: options.method, params: options.params });
  const headers = applyProtocolVersionHeader(
    mergeHeaders(options.headers, {
      "content-type": "application/json",
      accept: "application/json",
    }),
    options.protocolVersion,
  );
  const isSend = options.method === RPC_METHODS["0.3"].send || options.method === RPC_METHODS["1.0"].send;
  const { status, text } = await fetchCapped(url, {
    method: "POST",
    headers,
    body,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    maxBytes: MAX_RPC_BODY_BYTES,
    fetchImpl: options.fetchImpl,
    preserveSendRejectionOnAbort: isSend,
  });
  if (status === 502) {
    if (isSend) throw new A2AError("Agent withheld its reply (HTTP 502)", { status, reason: REPLY_WITHHELD });
    throw new A2AError("A2A request failed with HTTP 502", { status });
  }

  let parsed;
  try {
    parsed = parseJsonBody(text, status);
  } catch (err) {
    if (status >= 400) {
      throw new A2AError(`A2A request failed with HTTP ${status}: ${snippet(text) || "(no body)"}`, { status, cause: err });
    }
    throw err;
  }

  const envelope = /** @type {{ jsonrpc?: string; id?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown } }} */ (
    parsed
  );
  if (envelope && typeof envelope === "object" && envelope.error) {
    // Only an error verified as this request's own answer may trigger another protocol attempt.
    throw rpcError(envelope.error, status, { allowProtocolFallback: isOwnRpcError(status, envelope, id) });
  }
  if (status >= 400) {
    throw new A2AError(`A2A request failed with HTTP ${status}: ${snippet(text)}`, { status });
  }
  if (!envelope || typeof envelope !== "object" || !("result" in envelope)) {
    throw new A2AError(`Malformed JSON-RPC response (HTTP ${status}): ${snippet(text)}`, { status });
  }
  if (envelope.id !== undefined && envelope.id !== null && envelope.id !== id) {
    throw new A2AError("JSON-RPC response id does not match request id", { status });
  }
  return envelope.result;
}

/**
 * Parses an SSE byte stream into `{ event, data, id }` frames.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {{ maxBytes?: number; signal?: AbortSignal }} [options]
 * @returns {AsyncGenerator<{ event: string; data: string; id?: string }>}
 */
export async function* parseSseStream(stream, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_SSE_BYTES;
  const { signal } = options;
  signal?.throwIfAborted();
  const reader = stream.getReader();
  const abortRead = () => { void reader.cancel().catch(() => {}); };
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let total = 0;
  let frameCount = 0;
  let event = "message";
  /** @type {string[]} */
  let dataLines = [];
  /** @type {string | undefined} */
  let lastId;

  const flush = function* () {
    if (dataLines.length === 0) {
      event = "message";
      return;
    }
    if (++frameCount > MAX_SSE_FRAMES) throw new A2AError(`SSE stream exceeds limit of ${MAX_SSE_FRAMES} frames`);
    const frame = { event, data: dataLines.join("\n"), id: lastId };
    event = "message";
    dataLines = [];
    yield frame;
  };

  const handleLine = function* (/** @type {string} */ line) {
    if (line === "") {
      yield* flush();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        event = value || "message";
        break;
      case "data":
        dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) lastId = value;
        break;
      default:
        break; // retry and unknown fields are ignored
    }
  };

  let skipNextLf = false;
  try {
    signal?.addEventListener("abort", abortRead, { once: true });
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new A2AError(`SSE stream exceeds limit of ${maxBytes} bytes`);
      }
      let chunk = decoder.decode(value, { stream: true });
      if (skipNextLf && chunk.length > 0) {
        skipNextLf = false;
        if (chunk.startsWith("\n")) chunk = chunk.slice(1);
      }
      buffer += chunk;
      let newline;
      while ((newline = buffer.search(/\r\n|\n|\r/)) !== -1) {
        const line = buffer.slice(0, newline);
        const isCrLf = buffer.startsWith("\r\n", newline);
        const isTrailingCr = !isCrLf && buffer[newline] === "\r" && newline === buffer.length - 1;
        buffer = buffer.slice(newline + (isCrLf ? 2 : 1));
        if (isTrailingCr) skipNextLf = true;
        yield* handleLine(line);
      }
    }
    let tail = decoder.decode();
    if (skipNextLf && tail.startsWith("\n")) tail = tail.slice(1);
    buffer += tail;
    if (buffer) yield* handleLine(buffer);
    yield* flush();
  } finally {
    signal?.removeEventListener("abort", abortRead);
    reader.releaseLock();
    void stream.cancel().catch(() => {});
  }
}

/**
 * Extracts concatenated text from A2A `parts`.
 *
 * @param {unknown} parts
 * @returns {string}
 */
export function textFromParts(parts) {
  if (!Array.isArray(parts)) return "";
  const texts = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = /** @type {{ kind?: string; type?: string; text?: unknown }} */ (part);
    const kind = p.kind ?? p.type;
    if ((kind === "text" || kind === undefined) && typeof p.text === "string") {
      texts.push(p.text);
    }
  }
  return texts.join("");
}

/**
 * Unwraps A2A v1.0 union envelopes (`{ task }`, `{ message }`, `{ statusUpdate }`,
 * `{ artifactUpdate }`) or infers the kind of a bare v0.3 / Swival payload.
 *
 * @param {unknown} value
 * @returns {{ kind: string | undefined; payload: Record<string, any> } | undefined}
 */
function unwrapA2aPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = /** @type {Record<string, any>} */ (value);

  // v1.0 union wrappers (only when top-level is not already a bare Task/Message/Update)
  if (!obj.kind && !obj.status && !obj.parts && !obj.artifact) {
    if (obj.task && typeof obj.task === "object" && !Array.isArray(obj.task)) {
      return { kind: "task", payload: obj.task };
    }
    if (obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)) {
      return { kind: "message", payload: obj.message };
    }
    if (obj.statusUpdate && typeof obj.statusUpdate === "object" && !Array.isArray(obj.statusUpdate)) {
      return { kind: "status-update", payload: obj.statusUpdate };
    }
    if (obj.artifactUpdate && typeof obj.artifactUpdate === "object" && !Array.isArray(obj.artifactUpdate)) {
      return { kind: "artifact-update", payload: obj.artifactUpdate };
    }
  }

  if (typeof obj.kind === "string") {
    return { kind: obj.kind, payload: obj };
  }
  if (obj.role && Array.isArray(obj.parts) && !obj.status) {
    return { kind: "message", payload: obj };
  }
  if (obj.artifact && typeof obj.artifact === "object") {
    return { kind: "artifact-update", payload: obj };
  }
  if (obj.status && typeof obj.status === "object") {
    const looksLikeTask =
      Array.isArray(obj.artifacts) ||
      Array.isArray(obj.history) ||
      Array.isArray(obj.messages) ||
      (obj.id !== undefined && obj.taskId === undefined);
    return { kind: looksLikeTask ? "task" : "status-update", payload: obj };
  }
  return { kind: undefined, payload: obj };
}

/**
 * Extracts text from the latest agent message in a Task's `history` or `messages` array.
 *
 * @param {Record<string, any>} task
 * @returns {string}
 */
function latestAgentHistoryText(task) {
  const history = Array.isArray(task.history) ? task.history : Array.isArray(task.messages) ? task.messages : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (isAgentRole(msg?.role)) {
      const text = textFromParts(msg.parts);
      if (text) return text;
      break;
    }
  }
  return "";
}

/**
 * Normalizes a Task or Message result (v0.3 or v1.0) into `{ taskId, contextId, state, text, raw }`.
 *
 * @param {unknown} result
 * @param {boolean} [restricted]
 * @returns {{ taskId: string | undefined; contextId: string | undefined; state: string; text: string; raw: unknown }}
 */
export function normalizeResult(result, restricted = false) {
  const unwrapped = unwrapA2aPayload(result);
  if (!unwrapped) {
    return { taskId: undefined, contextId: undefined, state: "unknown", text: "", raw: result };
  }
  const { kind, payload: r } = unwrapped;
  if (kind === "message") {
    return {
      taskId: optionalSendTaskIdentifier(r.taskId, restricted),
      contextId: optionalTaskIdentifier(r.contextId, "contextId", restricted),
      state: "completed",
      text: textFromParts(r.parts),
      raw: result,
    };
  }
  const state = normalizeTaskState(r.status?.state);
  const artifactChunks = [];
  if (Array.isArray(r.artifacts)) {
    for (const artifact of r.artifacts) artifactChunks.push(textFromParts(artifact?.parts));
  }
  const artifactJoined = artifactChunks.filter(Boolean).join("\n");
  const chunks = artifactJoined ? [artifactJoined] : [];
  const statusText = textFromParts(r.status?.message?.parts);
  if (statusText && statusText !== artifactJoined) {
    chunks.push(statusText);
  }
  if (chunks.length === 0) {
    const historyText = latestAgentHistoryText(r);
    if (historyText) chunks.push(historyText);
  }
  return {
    taskId: taskIdentifier(r, restricted),
    contextId: optionalTaskIdentifier(r.contextId, "contextId", restricted),
    state,
    text: chunks.filter(Boolean).join("\n"),
    raw: result,
  };
}

/** @param {unknown} value */
function optionalSendTaskIdentifier(value, restricted = false) {
  if (!restricted && (value === null || value === "")) return undefined;
  return optionalTaskIdentifier(value, "taskId", restricted);
}

/** @param {Record<string, unknown>} task */
function taskIdentifier(task, restricted = false) {
  const id = optionalTaskIdentifier(task.id, "taskId", restricted);
  const taskId = optionalTaskIdentifier(task.taskId, "taskId", restricted);
  if (id !== undefined && taskId !== undefined && id !== taskId) throw new A2AError("Conflicting task IDs");
  return id ?? taskId;
}

/** @param {unknown} raw */
function normalizeTask(raw, restricted = false) {
  const task = unwrapA2aPayload(raw);
  if (task?.kind !== "task" || typeof task.payload.status?.state !== "string" ||
      ["artifacts", "history", "messages"].some((key) => task.payload[key] !== undefined && !Array.isArray(task.payload[key]))) {
    throw new A2AError("Malformed Task response");
  }
  const result = normalizeResult(raw, restricted);
  assertTaskIdentifier(result.taskId, "taskId", restricted);
  assertTaskIdentifier(result.contextId, "contextId", restricted);
  return result;
}

/**
 * Fetches and validates an Agent Card from an exact URL.
 *
 * @param {string} url
 * @param {{ headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; fetchImpl?: typeof fetch }} options
 * @returns {Promise<Record<string, unknown>>}
 */
async function fetchAgentCard(url, options) {
  const { status, text } = await fetchCapped(url, {
    headers: mergeHeaders(options.headers, { accept: "application/json" }),
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    maxBytes: MAX_AGENT_CARD_BYTES,
    fetchImpl: options.fetchImpl,
  });
  if (status === 404) {
    throw new A2AError(`Agent Card not found at ${redactUrl(url)} (HTTP 404)`, { status });
  }
  if (status >= 400) {
    throw new A2AError(`Agent Card request to ${redactUrl(url)} failed with HTTP ${status}`, { status });
  }
  const card = parseJsonBody(text, status);
  if (!card || typeof card !== "object" || Array.isArray(card)) {
    throw new A2AError(`Agent Card at ${redactUrl(url)} is not a JSON object`, { status });
  }
  return /** @type {Record<string, unknown>} */ (card);
}

/**
 * The root well-known Agent Card is relative to the gateway prefix, even if
 * the configured URL points to its `/a2a` endpoint.
 *
 * @param {string} baseUrl
 */
function discoveryBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith(AGENT_DIRECTORY_PATH)) {
    url.pathname = path.slice(0, -AGENT_DIRECTORY_PATH.length);
  }
  return url.toString();
}

/**
 * Fetches an Agent Card respecting the configured protocol version:
 * - `"0.3"`: `/.well-known/agent.json` only
 * - `"1.0"`: `/.well-known/agent-card.json` only
 * - `"auto"`: tries `/.well-known/agent.json`, falling back to `/.well-known/agent-card.json` on HTTP 404/405
 *
 * @param {string} baseUrl  Validated immutable base URL string
 * @param {string | undefined} agent
 * @param {"auto" | "0.3" | "1.0"} protocol
 * @param {{ pinnedOrigin?: string; headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ card: Record<string, unknown>; cardUrl: string }>}
 */
async function fetchAgentCardForProtocol(baseUrl, agent, protocol, options) {
  assertPinnedOrigin(baseUrl, options.pinnedOrigin);
  if (protocol === "1.0") {
    const cardUrl = buildAgentUrl(baseUrl, agent, AGENT_CARD_V1_PATH);
    const card = await fetchAgentCard(cardUrl, options);
    return { card, cardUrl };
  }
  const v03Url = buildAgentUrl(baseUrl, agent, AGENT_CARD_PATH);
  if (protocol === "0.3") {
    const card = await fetchAgentCard(v03Url, options);
    return { card, cardUrl: v03Url };
  }
  const totalTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  try {
    const card = await fetchAgentCard(v03Url, { ...options, timeoutMs: remainingTimeoutMs(deadline, totalTimeoutMs) });
    return { card, cardUrl: v03Url };
  } catch (err) {
    if (
      err instanceof A2AError &&
      (err.status === 404 || err.status === 405) &&
      !options.signal?.aborted
    ) {
      assertPinnedOrigin(baseUrl, options.pinnedOrigin);
      const v1Url = buildAgentUrl(baseUrl, agent, AGENT_CARD_V1_PATH);
      const card = await fetchAgentCard(v1Url, { ...options, timeoutMs: remainingTimeoutMs(deadline, totalTimeoutMs) });
      return { card, cardUrl: v1Url };
    }
    throw err;
  }
}

/**
 * Normalizes a directory listing (`GET /a2a`) into agent names.
 *
 * @param {unknown} directory
 * @returns {Array<{ name: string; description?: string; url?: string }>}
 */
export function normalizeDirectory(directory) {
  const list = Array.isArray(directory)
    ? directory
    : directory && typeof directory === "object" && Array.isArray(/** @type {any} */ (directory).agents)
      ? /** @type {any} */ (directory).agents
      : [];
  /** @type {Array<{ name: string; description?: string; url?: string }>} */
  const agents = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      agents.push({ name: entry });
    } else if (entry && typeof entry === "object") {
      const e = /** @type {any} */ (entry);
      const name = e.name ?? e.id ?? e.agent;
      if (typeof name === "string" && name) {
        agents.push({
          name,
          description: typeof e.description === "string" ? e.description : undefined,
          url: typeof e.url === "string" ? e.url : undefined,
        });
      }
    }
  }
  return agents;
}

/**
 * Extracts a JSON-RPC interface entry from an A2A v1.0 `supportedInterfaces` array.
 *
 * @param {Record<string, unknown>} card
 * @returns {{ url?: string; protocolVersion?: string }}
 */
function extractSupportedInterface(card) {
  if (!Array.isArray(card.supportedInterfaces)) return {};
  const entries = card.supportedInterfaces.filter((item) => item && typeof item === "object");
  const preferred =
    entries.find((item) => String(/** @type {any} */ (item).protocolBinding ?? "").toUpperCase() === "JSONRPC") ??
    entries[0];
  if (!preferred) return {};
  const p = /** @type {any} */ (preferred);
  return {
    url: typeof p.url === "string" ? p.url : undefined,
    protocolVersion: typeof p.protocolVersion === "string" ? p.protocolVersion : undefined,
  };
}

/**
 * Summarizes an Agent Card for display.
 *
 * @param {Record<string, unknown>} card
 * @param {string | undefined} agent
 * @param {string} cardUrl
 */
function summarizeCard(card, agent, cardUrl) {
  const skills = Array.isArray(card.skills)
    ? card.skills
        .filter((skill) => skill && typeof skill === "object")
        .map((skill) => {
          const s = /** @type {any} */ (skill);
          return { id: s.id, name: s.name, description: s.description };
        })
    : [];
  const capabilities = card.capabilities && typeof card.capabilities === "object" ? card.capabilities : {};
  const iface = extractSupportedInterface(card);
  const url = typeof card.url === "string" ? card.url : iface.url;
  const protocolVersion =
    typeof card.protocolVersion === "string" ? card.protocolVersion : iface.protocolVersion;
  return {
    agent,
    name: typeof card.name === "string" ? card.name : agent ?? "(unnamed)",
    description: typeof card.description === "string" ? card.description : undefined,
    url,
    version: typeof card.version === "string" ? card.version : undefined,
    ...(protocolVersion ? { protocolVersion } : {}),
    streaming: Boolean(/** @type {any} */ (capabilities).streaming),
    skills,
    cardUrl,
    card,
  };
}

/**
 * Discovers A2A agents.
 *
 * - With `agent`: fetches `/a2a/{agent}/.well-known/agent.json` (v0.3) or `agent-card.json` (v1.0).
 * - Without `agent`: fetches the root Agent Card and the `GET /a2a` directory
 *   (each optional; at least one must succeed) and resolves each directory entry's card.
 *
 * @param {{
 *   baseUrl: string | URL;
 *   agent?: string;
 *   protocol?: "auto" | "0.3" | "1.0";
 *   pinnedOrigin?: string | URL;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<{ baseUrl: string; agents: Array<ReturnType<typeof summarizeCard>>; directory: Array<{ name: string }>; errors: string[] }>}
 */
export async function discoverAgents(options) {
  const { baseUrl, pinnedOrigin } = snapshotTarget(options?.baseUrl, options?.pinnedOrigin);
  const agent = normalizeAgent(options.agent);
  const protocol = normalizeProtocol(options.protocol) ?? DEFAULT_PROTOCOL;
  const common = {
    pinnedOrigin,
    headers: options.headers,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  };

  if (agent) {
    const { card, cardUrl } = await fetchAgentCardForProtocol(baseUrl, agent, protocol, common);
    return { baseUrl, agents: [summarizeCard(card, agent, cardUrl)], directory: [{ name: agent }], errors: [] };
  }

  /** @type {string[]} */
  const errors = [];
  const directoryUrl = buildAgentUrl(baseUrl, undefined, AGENT_DIRECTORY_PATH);

  const [rootCardResult, directoryResult] = await Promise.allSettled([
    fetchAgentCardForProtocol(discoveryBaseUrl(baseUrl), undefined, protocol, common),
    fetchCapped(directoryUrl, {
      headers: mergeHeaders(options.headers, { accept: "application/json" }),
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      maxBytes: MAX_AGENT_CARD_BYTES,
      fetchImpl: options.fetchImpl,
    }),
  ]);

  /** @type {Array<ReturnType<typeof summarizeCard>>} */
  const agents = [];
  if (rootCardResult.status === "fulfilled") {
    agents.push(summarizeCard(rootCardResult.value.card, undefined, rootCardResult.value.cardUrl));
  } else {
    errors.push(`root card: ${rootCardResult.reason?.message ?? String(rootCardResult.reason)}`);
  }

  /** @type {Array<{ name: string; description?: string; url?: string }>} */
  let directory = [];
  if (directoryResult.status === "fulfilled") {
    const { status, text } = directoryResult.value;
    if (status >= 200 && status < 300) {
      try {
        directory = normalizeDirectory(parseJsonBody(text, status));
      } catch (err) {
        errors.push(`directory: ${/** @type {Error} */ (err).message}`);
      }
    } else {
      errors.push(`directory: HTTP ${status}`);
    }
  } else {
    errors.push(`directory: ${directoryResult.reason?.message ?? String(directoryResult.reason)}`);
  }

  const defaultCardPath = protocol === "1.0" ? AGENT_CARD_V1_PATH : AGENT_CARD_PATH;
  /** @type {Array<{ entry: { name: string; description?: string; url?: string }; name: string; fallbackCardUrl: string }>} */
  const validDirectory = [];
  for (const entry of directory) {
    try {
      const name = normalizeAgent(entry.name);
      if (!name) {
        errors.push("directory entry: agent name is required");
        continue;
      }
      const fallbackCardUrl = buildAgentUrl(baseUrl, name, defaultCardPath);
      validDirectory.push({ entry, name, fallbackCardUrl });
    } catch (err) {
      errors.push(`${entry.name}: ${/** @type {Error} */ (err).message}`);
    }
  }

  const cardResults = await Promise.allSettled(
    validDirectory.map(async ({ name }) => {
      const { card, cardUrl } = await fetchAgentCardForProtocol(baseUrl, name, protocol, common);
      return summarizeCard(card, name, cardUrl);
    }),
  );
  cardResults.forEach((result, index) => {
    if (result.status === "fulfilled") {
      agents.push(result.value);
    } else {
      const { entry, name, fallbackCardUrl } = validDirectory[index];
      errors.push(`${name}: ${result.reason?.message ?? String(result.reason)}`);
      agents.push({
        agent: name,
        name: entry.name,
        description: entry.description,
        url: entry.url,
        version: undefined,
        streaming: false,
        skills: [],
        cardUrl: fallbackCardUrl,
        card: {},
      });
    }
  });

  if (agents.length === 0) {
    throw new A2AError(`No A2A agents discovered at ${redactUrl(baseUrl)}: ${errors.join("; ")}`);
  }
  return { baseUrl, agents, directory, errors };
}

/**
 * Fetches a single Agent Card: `/a2a/{agent}/.well-known/agent[-card].json`, or the root card
 * when `agent` is omitted.
 *
 * @param {{
 *   baseUrl: string | URL;
 *   agent?: string;
 *   protocol?: "auto" | "0.3" | "1.0";
 *   pinnedOrigin?: string | URL;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} options
 */
export async function getAgentCard(options) {
  const { baseUrl, pinnedOrigin } = snapshotTarget(options?.baseUrl, options?.pinnedOrigin);
  const agent = normalizeAgent(options.agent);
  const protocol = normalizeProtocol(options.protocol) ?? DEFAULT_PROTOCOL;
  const cardBaseUrl = agent === undefined ? discoveryBaseUrl(baseUrl) : baseUrl;
  const { card, cardUrl } = await fetchAgentCardForProtocol(cardBaseUrl, agent, protocol, {
    pinnedOrigin,
    headers: options.headers,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
  });
  return summarizeCard(card, agent, cardUrl);
}

function resolveMessageId(/** @type {unknown} */ value) {
  if (value === undefined) return newId();
  if (typeof value !== "string" || !value.trim()) throw new A2AError("messageId must be a non-empty string");
  return value.trim();
}

/**
 * Builds the `message/send` / `SendMessage` (or streaming) params object.
 *
 * @param {{
 *   message: string;
 *   messageId?: string;
 *   taskId?: string;
 *   contextId?: string;
 *   metadata?: Record<string, unknown>;
 *   protocol?: "auto" | "0.3" | "1.0";
 * }} input
 */
export function buildMessageParams(input) {
  if (typeof input.message !== "string" || !input.message.trim()) {
    throw new A2AError("message must be a non-empty string");
  }
  const protocol = normalizeProtocol(input.protocol) ?? "0.3";
  const messageId = resolveMessageId(input.messageId);
  /** @type {Record<string, unknown>} */
  const message =
    protocol === "1.0"
      ? {
          role: "ROLE_USER",
          messageId,
          parts: [{ text: input.message }],
        }
      : {
          kind: "message",
          role: "user",
          messageId,
          parts: [{ kind: "text", text: input.message }],
        };
  if (input.taskId) message.taskId = String(input.taskId);
  if (input.contextId) message.contextId = String(input.contextId);
  if (input.metadata) message.metadata = input.metadata;
  return { message };
}

/**
 * Sends a message with `message/send` / `SendMessage` (default) or `message/stream` /
 * `SendStreamingMessage` (SSE).
 *
 * Returns `{ taskId, contextId, state, text, raw }`. When the agent withholds its reply
 * (HTTP 502 or JSON-RPC error with `data.reason === "reply_withheld"`), the returned
 * `state` is `"reply_withheld"` and `error` carries the message; no exception is thrown.
 * An interrupted stream throws `A2AError` with `taskId` if the task is known.
 *
 * @param {{
 *   baseUrl: string | URL;
 *   agent?: string;
 *   protocol?: "auto" | "0.3" | "1.0";
 *   pinnedOrigin?: string | URL;
 *   message: string;
 *   messageId?: string;
 *   taskId?: string;
 *   contextId?: string;
 *   metadata?: Record<string, unknown>;
 *   stream?: boolean;
 *   restricted?: boolean;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   onEvent?: (event: StreamEvent) => void;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<{ taskId: string | undefined; contextId: string | undefined; state: string; text: string; raw: unknown; error?: string; events?: unknown[] }>}
 */
export async function sendMessage(options) {
  const { baseUrl, pinnedOrigin } = snapshotTarget(options?.baseUrl, options?.pinnedOrigin);
  const agent = normalizeAgent(options.agent);
  const protocol = normalizeProtocol(options.protocol) ?? DEFAULT_PROTOCOL;
  const initialVersion = protocol === "1.0" ? "1.0" : "0.3";
  const stream = Boolean(options.stream);
  const defaultTimeoutMs = stream ? DEFAULT_STREAM_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const totalTimeoutMs = normalizeTimeoutMs(options.timeoutMs, defaultTimeoutMs);
  const deadline = Date.now() + totalTimeoutMs;
  const messageSnapshot = {
    message: options.message,
    messageId: resolveMessageId(options.messageId),
    taskId: optionalTaskIdentifier(options.taskId, "taskId", options.restricted),
    contextId: optionalTaskIdentifier(options.contextId, "contextId", options.restricted),
    metadata: options.metadata,
  };
  const headersSnapshot = options.headers ? { ...options.headers } : undefined;
  const signal = options.signal;
  const observed = observeStream(options.onEvent);
  const restricted = options.restricted === true;
  const fetchImpl = options.fetchImpl;

  /**
   * @param {"0.3" | "1.0"} wireVersion
   */
  const attempt = async (wireVersion) => {
    const params = buildMessageParams({ ...messageSnapshot, protocol: wireVersion });
    const timeoutMs = remainingTimeoutMs(deadline, totalTimeoutMs);
    if (stream) {
      return streamRpc(
        {
          baseUrl,
          agent,
          pinnedOrigin,
          taskId: messageSnapshot.taskId,
          contextId: messageSnapshot.contextId,
          headers: headersSnapshot,
          signal,
          timeoutMs,
          onEvent: observed.onEvent,
          fetchImpl,
          restricted,
        },
        params,
        wireVersion,
        "stream",
      );
    }
    const result = await rpcCall({
      baseUrl,
      agent,
      pinnedOrigin,
      protocolVersion: wireVersion,
      method: RPC_METHODS[wireVersion].send,
      params,
      headers: headersSnapshot,
      signal,
      timeoutMs,
      fetchImpl,
    });
    return normalizeResult(result, restricted);
  };

  try {
    try {
      return await attempt(initialVersion);
    } catch (err) {
      if (!observed.seen() && protocol === "auto" && initialVersion === "0.3" && isRetryableProtocolFallback(err) && !signal?.aborted) {
        return await attempt("1.0");
      }
      throw err;
    }
  } catch (err) {
    if (!stream && err instanceof A2AError && err.reason === REPLY_WITHHELD) {
      return {
        taskId: messageSnapshot.taskId,
        contextId: messageSnapshot.contextId,
        state: REPLY_WITHHELD,
        text: "",
        raw: err.data ?? null,
        error: err.message,
      };
    }
    throw err;
  }
}

/**
 * One accepted stream event. `contextId` falls back to the caller's or an earlier event's value;
 * `serverContextId` is only what the server put on this event, `undefined` when it omitted one.
 *
 * @typedef {{ kind: string; taskId?: string; contextId?: string; serverContextId?: string; state?: string; text?: string; final?: boolean; raw: unknown }} StreamEvent
 */

/**
 * @typedef {{ baseUrl: string; agent?: string; pinnedOrigin?: string; taskId?: string; contextId?: string;
 *   headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number; restricted?: boolean;
 *   onEvent?: (event: StreamEvent) => void; fetchImpl?: typeof fetch }} StreamOptions
 * @param {StreamOptions} options
 * @param {Record<string, unknown>} params
 * @param {"0.3" | "1.0"} wireVersion
 * @param {"stream" | "subscribeToTask"} operation
 */
async function streamRpc(options, params, wireVersion, operation) {
  assertPinnedOrigin(options.baseUrl, options.pinnedOrigin);
  const subscribe = operation === "subscribeToTask";
  const method = RPC_METHODS[wireVersion][operation];
  const url = buildRpcUrl(options.baseUrl, options.agent);
  const id = newId();
  const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const headers = applyProtocolVersionHeader(
    mergeHeaders(options.headers, { "content-type": "application/json", accept: "text/event-stream" }),
    wireVersion,
  );
  const { signal, cleanup } = withTimeout(options.signal, options.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS);
  const fetchImpl = options.fetchImpl ?? fetch;

  /** @type {unknown[]} */
  const events = [];
  let accepted = false;
  let sawJsonFrame = false;
  let taskId = options.taskId;
  let contextId = options.contextId;
  let state = "submitted";
  /** @type {Map<string, string>} */
  const artifactText = new Map();
  let messageText = "";
  let statusText = "";
  let historyText = "";

  const collectText = () => {
    const artifacts = [...artifactText.values()].filter(Boolean).join("\n");
    return [artifacts, messageText, statusText === artifacts ? "" : statusText].filter(Boolean).join("\n") || historyText;
  };

  const withheld = (/** @type {string} */ message, /** @type {unknown} */ raw) => ({
    taskId, contextId, state: REPLY_WITHHELD, text: collectText(), raw, error: message, events,
  });

  const interruptionMessage = (/** @type {string} */ message) =>
    taskId ? `${message} (taskId: ${JSON.stringify(taskId)})` : message;
  const withInterruptedTaskId = (/** @type {unknown} */ cause) => {
    if (!taskId || signal.aborted) return cause;
    const info = cause instanceof A2AError ? cause : undefined;
    const message = info?.message ?? `A2A stream interrupted: ${describeCause(cause)}`;
    return new A2AError(interruptionMessage(message), { ...info, taskId, cause });
  };

  const readFrames = async function* (/** @type {ReadableStream<Uint8Array>} */ body) {
    try {
      yield* parseSseStream(body, { maxBytes: MAX_SSE_BYTES, signal });
    } catch (cause) {
      throw withInterruptedTaskId(cause);
    }
  };

  try {
    signal.throwIfAborted();
    let response;
    try {
      response = await fetchImpl(url, { method: "POST", headers, body, redirect: "error", signal });
    } catch (cause) {
      if (isLocalInterruption(cause)) throw cause;
      if (signal.aborted) throw signal.reason;
      const message = `A2A request to ${redactUrl(url)} failed: ${describeCause(cause)}`;
      throw new A2AError(interruptionMessage(message), { taskId, cause });
    }
    signal.throwIfAborted();
    if (response.status === 502) {
      void response.body?.cancel().catch(() => {});
      if (!subscribe) return withheld("Agent withheld its reply (HTTP 502)", null);
      throw new A2AError(`${method} failed with HTTP 502`, { status: 502 });
    }

    const { status } = response;
    /** Marks a send failure that this request verified as a refusal of the streaming method.
     * @template {A2AError} T @param {T} err @param {unknown} responseBody */
    const markStreamingRefusal = (err, responseBody) => {
      if (!subscribe && !accepted && isStreamingRefusalResponse(status, responseBody, id)) {
        /** @type {any} */ (err)[STREAMING_REFUSAL] = true;
      }
      return err;
    };
    /** Rejects a JSON-RPC result or error that names another request before it is accepted or interpreted.
     * @param {Record<string, unknown>} envelope */
    const assertOwnResponseId = (envelope) => {
      if (envelope.id !== undefined && envelope.id !== null && envelope.id !== id) {
        throw new A2AError("JSON-RPC response id does not match request id", { status });
      }
    };
    /** A send may renegotiate the protocol only on an error this request verified as its own answer.
     * @param {unknown} responseBody */
    const allowsProtocolFallback = (responseBody) => subscribe || isOwnRpcError(status, responseBody, id);

    const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "text/event-stream") {
      const text = await readBodyCapped(response, MAX_RPC_BODY_BYTES, signal).catch((cause) => { throw withInterruptedTaskId(cause); });
      let parsed;
      try {
        parsed = parseJsonBody(text, response.status);
      } catch {
        // Neither the body nor the parser's message is quoted: both can carry text from a reply
        // this request never verified as its own. A non-JSON body is never a streaming refusal.
        throw new A2AError(`A2A streaming endpoint returned malformed JSON (HTTP ${response.status})`, { status: response.status });
      }
      const envelope = /** @type {any} */ (parsed);
      if (envelope?.error) {
        // Another request's error says nothing about this one, not even that its reply was withheld.
        assertOwnResponseId(envelope);
        const err = markStreamingRefusal(
          rpcError(envelope.error, response.status, { allowProtocolFallback: allowsProtocolFallback(envelope) }), envelope);
        if (!subscribe && err.reason === REPLY_WITHHELD) return withheld(err.message, err.data ?? null);
        if (subscribe && wireVersion === "1.0" && response.status === 400 && contentType === "application/json" &&
            envelope.jsonrpc === "2.0" && envelope.id === id && envelope.error.code === -32004 &&
            envelope.error.message === "Unsupported operation" && !Object.hasOwn(envelope.error, "data") &&
            !Object.hasOwn(envelope, "result")) {
          /** @type {any} */ (err)[TERMINAL_SUBSCRIBE_REFUSAL] = true;
        }
        throw err;
      }
      if (!response.ok) {
        throw new A2AError(`${method} failed with HTTP ${response.status}`, { status: response.status });
      }
      if (subscribe) throw new A2AError(`${method} did not return an SSE stream`);
      // A body without a `result` (such as `{"error":null}`) is not an accepted send. The body is
      // not quoted: it may be a bare Message or Task from a context the caller did not ask for.
      if (!envelope || typeof envelope !== "object" || !Object.hasOwn(envelope, "result")) {
        throw new A2AError(`Malformed JSON-RPC response (HTTP ${response.status}): missing result`, { status: response.status });
      }
      assertOwnResponseId(envelope);
      return { ...normalizeResult(envelope.result, options.restricted), events: [envelope.result] };
    }

    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw withInterruptedTaskId(new A2AError(`${method} failed to open an SSE stream (HTTP ${response.status})`, { status: response.status }));
    }

    for await (const frame of readFrames(response.body)) {
      signal.throwIfAborted();
      let envelope;
      try {
        envelope = JSON.parse(frame.data);
      } catch (cause) {
        if (subscribe) throw new A2AError("Malformed SSE JSON frame", { cause });
        continue; // Send streams may include non-JSON keep-alives.
      }
      const firstJsonFrame = !sawJsonFrame;
      sawJsonFrame = true;
      if (envelope?.error) {
        assertOwnResponseId(envelope);
        // A send error after any other JSON frame is never a protocol rejection of this request.
        const err = rpcError(envelope.error, response.status, {
          allowProtocolFallback: !accepted && (subscribe || firstJsonFrame) && allowsProtocolFallback(envelope),
        });
        if (!subscribe && err.reason === REPLY_WITHHELD) return withheld(err.message, err.data ?? null);
        // An error after any other JSON frame may follow work the server already started.
        throw firstJsonFrame ? markStreamingRefusal(err, envelope) : err;
      }
      // Only a JSON-RPC frame has a request `id`; in a bare event frame, a Task's `id` is its task id.
      if (envelope && typeof envelope === "object" && (Object.hasOwn(envelope, "result") || Object.hasOwn(envelope, "jsonrpc"))) {
        assertOwnResponseId(envelope);
      }
      const rawResult = envelope?.result ?? envelope;
      const event = unwrapA2aPayload(rawResult);
      if (!event || !event.kind || !["task", "status-update", "artifact-update", "message"].includes(event.kind)) {
        if (subscribe) throw new A2AError("Malformed subscription event");
        continue;
      }
      const { kind, payload: result } = event;
      if (subscribe && !accepted && wireVersion === "1.0" && kind !== "task") {
        throw new A2AError("SubscribeToTask requires an initial full Task snapshot");
      }
      if (subscribe && kind === "message") throw new A2AError("Unexpected Message in task subscription");
      if (subscribe && kind === "task") normalizeTask(rawResult, options.restricted);
      const eventTaskId = kind === "task" ? taskIdentifier(result, options.restricted)
        : subscribe ? assertTaskIdentifier(result.taskId, "taskId", options.restricted)
        : optionalSendTaskIdentifier(result.taskId, options.restricted);
      const eventContextId = optionalTaskIdentifier(result.contextId, "contextId", options.restricted);
      if ((taskId !== undefined && eventTaskId !== undefined && eventTaskId !== taskId) ||
          (subscribe && eventContextId !== undefined && eventContextId !== contextId)) {
        throw new A2AError("SSE taskId or contextId does not match the requested task");
      }
      if (subscribe && options.restricted && eventContextId !== contextId) throw new A2AError("Missing SSE contextId");
      taskId ??= eventTaskId;
      // Subscription context is caller-bound; sends use the server's context when present.
      if (!subscribe) contextId = eventContextId ?? contextId;
      accepted = true;
      events.push(envelope);

      let text = "";
      let final = false;
      if (kind === "status-update" || kind === "task") {
        const prevState = state;
        state = normalizeTaskState(result.status?.state);
        if (subscribe && !endsTurn(state) && !LIVE_STATES.has(state)) throw new A2AError("Invalid subscription task state");
        text = textFromParts(result.status?.message?.parts);
        if (kind === "task") {
          artifactText.clear();
          messageText = "";
          statusText = text;
          historyText = latestAgentHistoryText(result);
          if (Array.isArray(result.artifacts)) {
            for (const artifact of result.artifacts) {
              artifactText.set(artifact?.artifactId ?? newId(), textFromParts(artifact?.parts));
            }
          }
          text ||= historyText;
        } else if (text || state !== prevState) {
          statusText = text;
        }
        final = !subscribe && wireVersion === "0.3"
          ? result.final === true || (kind === "task" && TERMINAL_STATES.has(state))
          : endsTurn(state);
      } else if (kind === "artifact-update") {
        const artifact = result.artifact;
        if (subscribe && (!artifact || typeof artifact !== "object" || !Array.isArray(artifact.parts) || artifact.parts.length === 0)) {
          throw new A2AError("Malformed subscription artifact update");
        }
        const safeArtifact = artifact && typeof artifact === "object" ? artifact : {};
        const key = safeArtifact.artifactId ?? "default";
        text = textFromParts(safeArtifact.parts);
        artifactText.set(key, result.append ? (artifactText.get(key) ?? "") + text : text);
        if (state === "submitted") state = "working";
      } else {
        messageText = text = textFromParts(result.parts);
        state = "completed";
        final = true;
      }
      options.onEvent?.({ kind, taskId, contextId, serverContextId: eventContextId, state, text,
        final: final || (!subscribe && Boolean(result.final ?? result.lastChunk)), raw: result });
      signal.throwIfAborted();
      if (final) break;
    }

    signal.throwIfAborted();
    if (subscribe && !endsTurn(state)) {
      throw withInterruptedTaskId(new A2AError("SSE stream interrupted before a terminal or paused task state"));
    }
    // Without one accepted event there is no evidence the message was received: never report it as submitted.
    if (!accepted) throw withInterruptedTaskId(new A2AError("SSE stream interrupted before any A2A event"));
    return { taskId, contextId, state, text: collectText(), raw: events.at(-1) ?? null, events };
  } catch (err) {
    const interruption = isLocalInterruption(err) ? err
      : signal.aborted && (subscribe || !(err instanceof JsonRpcError)) ? signal.reason : undefined;
    if (!(interruption instanceof A2AError)) throw err;
    if (!taskId) throw interruption;
    throw new A2AError(interruptionMessage(interruption.message), { ...interruption, taskId, cause: interruption.cause });
  } finally {
    cleanup();
  }
}

/**
 * Accepts either `fn(options)` (with `options.baseUrl`) or `fn(baseUrl, options)`.
 *
 * @param {any} baseUrlOrOptions
 * @param {any} [maybeOptions]
 * @returns {any}
 */
function withBaseUrl(baseUrlOrOptions, maybeOptions) {
  if (typeof baseUrlOrOptions === "string" || baseUrlOrOptions instanceof URL) {
    return { ...(maybeOptions ?? {}), baseUrl: baseUrlOrOptions };
  }
  return baseUrlOrOptions ?? {};
}

/**
 * @typedef {{ baseUrl: string | URL; agent?: string; protocol?: "auto" | "0.3" | "1.0";
 *   pinnedOrigin?: string | URL; headers?: Record<string, string>; signal?: AbortSignal;
 *   timeoutMs?: number; restricted?: boolean; fetchImpl?: typeof fetch }} TaskConnectionOptions
 * @typedef {{ contextId?: string; status?: string; pageSize?: number; pageToken?: string; includeArtifacts?: boolean }} ListFilters
 * @typedef {TaskConnectionOptions & ListFilters} ListOptions
 * @typedef {TaskConnectionOptions & { taskId: string; contextId: string; onEvent?: (event: StreamEvent) => void }} SubscribeOptions
 * @typedef {SubscribeOptions & ListFilters} AttachOptions
 */

/** @param {TaskConnectionOptions} options */
function snapshotTaskConnection(options, defaultTimeout = DEFAULT_TIMEOUT_MS) {
  const target = snapshotTarget(options.baseUrl, options.pinnedOrigin);
  const protocol = normalizeProtocol(options.protocol) ?? DEFAULT_PROTOCOL;
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs, defaultTimeout);
  const deadline = Date.now() + timeoutMs;
  return {
    ...target,
    agent: normalizeAgent(options.agent),
    headers: options.headers ? { ...options.headers } : undefined,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    restricted: options.restricted === true,
    protocol,
    remaining: () => remainingTimeoutMs(deadline, timeoutMs),
  };
}

/**
 * @template T
 * @param {"auto" | "0.3" | "1.0"} protocol
 * @param {AbortSignal | undefined} signal
 * @param {(version: "0.3" | "1.0") => Promise<T>} attempt
 * @param {() => boolean} [canRetry]
 */
async function negotiateTaskProtocol(protocol, signal, attempt, canRetry = () => true) {
  const version = protocol === "1.0" ? /** @type {const} */ ("1.0") : /** @type {const} */ ("0.3");
  try {
    return { result: await attempt(version), version };
  } catch (err) {
    if (protocol !== "auto" || !canRetry() || !isRetryableProtocolFallback(err) || signal?.aborted) throw err;
    return { result: await attempt("1.0"), version: /** @type {const} */ ("1.0") };
  }
}

function validatePageToken(/** @type {unknown} */ token) {
  if (typeof token !== "string" || Buffer.byteLength(token) > 1024) throw new A2AError("Invalid pageToken (maximum 1024 bytes)");
  return token;
}

/** @param {ListFilters} options */
function listParams(options, restricted = false) {
  /** @type {Record<string, unknown>} */
  const params = {};
  if (options.contextId !== undefined) params.contextId = assertTaskIdentifier(options.contextId, "contextId", restricted);
  if (options.status !== undefined) {
    const wire = WIRE_STATUS.get(normalizeTaskState(options.status));
    if (wire === undefined) throw new A2AError("Invalid task status filter");
    params.status = wire;
  }
  if (options.pageSize !== undefined) {
    if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 100) throw new A2AError("pageSize must be an integer from 1 to 100");
    params.pageSize = options.pageSize;
  }
  if (options.pageToken !== undefined) params.pageToken = validatePageToken(options.pageToken);
  if (options.includeArtifacts !== undefined) {
    if (typeof options.includeArtifacts !== "boolean") throw new A2AError("includeArtifacts must be a boolean");
    params.includeArtifacts = options.includeArtifacts;
  }
  return params;
}

/**
 * @param {ReturnType<typeof snapshotTaskConnection>} conn
 * @param {ReturnType<typeof listParams>} params
 */
async function listTaskPage(conn, params) {
  const { result, version } = await negotiateTaskProtocol(conn.protocol, conn.signal, (protocolVersion) => rpcCall({
    ...conn, protocolVersion, method: RPC_METHODS[protocolVersion].listTasks, params, timeoutMs: conn.remaining(),
  }));
  const page = /** @type {{ tasks?: unknown[]; nextPageToken?: unknown }} */ (result);
  if (!page || !Array.isArray(page.tasks) || page.tasks.length > (typeof params.pageSize === "number" ? params.pageSize : 100)) throw new A2AError("Malformed task list page");
  const nextPageToken = page.nextPageToken === undefined ? undefined : validatePageToken(page.nextPageToken);
  const tasks = page.tasks.map((raw) => {
    const task = normalizeTask(raw, conn.restricted);
    if (params.contextId !== undefined && task.contextId !== params.contextId) throw new A2AError("Listed Task contextId does not match list scope");
    return task;
  });
  return { tasks, nextPageToken, version };
}

/** Fetch one task page; tokens are opaque and no additional page is fetched.
 * @param {ListOptions | string | URL} baseUrlOrOptions
 * @param {Omit<ListOptions, "baseUrl">} [maybeOptions]
 */
export async function listTasks(baseUrlOrOptions, maybeOptions) {
  const options = /** @type {ListOptions} */ (withBaseUrl(baseUrlOrOptions, maybeOptions));
  const conn = snapshotTaskConnection(options);
  const { tasks, nextPageToken } = await listTaskPage(conn, listParams(options, conn.restricted));
  return { tasks, nextPageToken };
}

/** Bind fallback to this attempt, even if an observer throws a previously received remote error.
 * @param {StreamOptions["onEvent"]} observer
 */
function observeStream(observer) {
  let accepted = false;
  return {
    seen: () => accepted,
    onEvent(/** @type {StreamEvent} */ event) {
      accepted = true;
      observer?.(event);
    },
  };
}

/** Subscribe in the foreground to an explicitly identified task and context.
 * @param {SubscribeOptions | string | URL} baseUrlOrOptions
 * @param {Omit<SubscribeOptions, "baseUrl">} [maybeOptions]
 */
export async function subscribeToTask(baseUrlOrOptions, maybeOptions) {
  const options = /** @type {SubscribeOptions} */ (withBaseUrl(baseUrlOrOptions, maybeOptions));
  const conn = snapshotTaskConnection(options, DEFAULT_STREAM_TIMEOUT_MS);
  const taskId = assertTaskIdentifier(options.taskId, "taskId", conn.restricted);
  const contextId = assertTaskIdentifier(options.contextId, "contextId", conn.restricted);
  const observed = observeStream(options.onEvent);
  const { result } = await negotiateTaskProtocol(conn.protocol, conn.signal, (version) => streamRpc({
    ...conn, taskId, contextId, onEvent: observed.onEvent, timeoutMs: conn.remaining(),
  }, { id: taskId }, version, "subscribeToTask"), () => !observed.seen());
  return result;
}

/** List one bound page, check the authoritative task, and subscribe only if live.
 * @param {AttachOptions | string | URL} baseUrlOrOptions
 * @param {Omit<AttachOptions, "baseUrl">} [maybeOptions]
 */
export async function attachTask(baseUrlOrOptions, maybeOptions) {
  const options = /** @type {AttachOptions} */ (withBaseUrl(baseUrlOrOptions, maybeOptions));
  const conn = snapshotTaskConnection(options, DEFAULT_STREAM_TIMEOUT_MS);
  const taskId = assertTaskIdentifier(options.taskId, "taskId", conn.restricted);
  const contextId = assertTaskIdentifier(options.contextId, "contextId", conn.restricted);
  const params = listParams(options, conn.restricted);
  const observed = observeStream(options.onEvent);
  // List is the only operation allowed to negotiate; all subsequent calls use its version.
  const page = await listTaskPage(conn, params);
  const listed = page.tasks.find((task) => task.taskId === taskId);
  if (!listed) {
    if (params.pageToken || page.nextPageToken) throw new A2AError("Task absent from bounded list page", { reason: "bounded_page_miss" });
    throw new A2AError("Task not found in list scope", { reason: "task_not_found" });
  }
  const get = async () => {
    const task = await callTask({ ...conn, protocol: page.version }, "getTask", { id: taskId }, true);
    if (task.taskId !== taskId || task.contextId !== listed.contextId) throw new A2AError("GetTask returned a mismatching taskId or contextId");
    return task;
  };
  const task = await get();
  if (endsTurn(task.state)) return task;
  if (!LIVE_STATES.has(task.state)) throw new A2AError("Cannot attach to task in an unknown or withheld state");
  try {
    return await streamRpc({ ...conn, taskId, contextId, onEvent: observed.onEvent, timeoutMs: conn.remaining() }, { id: taskId }, page.version, "subscribeToTask");
  } catch (err) {
    if (observed.seen() || !(err instanceof A2AError) || /** @type {any} */ (err)[TERMINAL_SUBSCRIBE_REFUSAL] !== true) throw err;
    try {
      const ended = await get();
      if (!ENDED_TERMINAL_STATES.has(ended.state)) throw new A2AError(`Fallback GetTask returned state ${ended.state}, not an ended state`);
      return ended;
    } catch (fallback) {
      throw new A2AError(`${err.message}; fallback GetTask failed: ${describeCause(fallback)}`, {
        code: err.code,
        status: err.status,
        cause: new AggregateError([err, fallback], "SubscribeToTask refusal and fallback GetTask failure"),
      });
    }
  }
}

/**
 * @param {ReturnType<typeof snapshotTaskConnection>} conn
 * @param {"getTask" | "cancelTask"} operation
 * @param {Record<string, unknown>} params
 */
async function callTask(conn, operation, params, requireTask = conn.restricted) {
  const { result } = await negotiateTaskProtocol(conn.protocol, conn.signal, (protocolVersion) => rpcCall({
    ...conn, protocolVersion, method: RPC_METHODS[protocolVersion][operation], params, timeoutMs: conn.remaining(),
  }));
  return requireTask ? normalizeTask(result, conn.restricted) : normalizeResult(result);
}

/**
 * Fetches a task with `tasks/get` (v0.3) or `GetTask` (v1.0).
 * @param {string | URL | (TaskConnectionOptions & { taskId: string; historyLength?: number })} baseUrlOrOptions
 * @param {Record<string, any>} [maybeOptions]
 */
export async function getTask(baseUrlOrOptions, maybeOptions) {
  const options = withBaseUrl(baseUrlOrOptions, maybeOptions);
  const conn = snapshotTaskConnection(options);
  if (!options.taskId) throw new A2AError("taskId is required");
  /** @type {Record<string, unknown>} */
  const params = { id: conn.restricted ? assertTaskIdentifier(options.taskId, "taskId", true) : String(options.taskId) };
  if (Number.isInteger(options.historyLength)) params.historyLength = options.historyLength;
  return callTask(conn, "getTask", params);
}

/**
 * Cancels a task with `tasks/cancel` (v0.3) or `CancelTask` (v1.0).
 * @param {string | URL | (TaskConnectionOptions & { taskId: string })} baseUrlOrOptions
 * @param {Record<string, any>} [maybeOptions]
 */
export async function cancelTask(baseUrlOrOptions, maybeOptions) {
  const options = withBaseUrl(baseUrlOrOptions, maybeOptions);
  const conn = snapshotTaskConnection(options);
  if (!options.taskId) throw new A2AError("taskId is required");
  const id = conn.restricted ? assertTaskIdentifier(options.taskId, "taskId", true) : String(options.taskId);
  return callTask(conn, "cancelTask", { id });
}

/**
 * Builds `<base>/files/{taskId}/{name}` after validating both segments.
 *
 * @param {string | URL} baseUrl
 * @param {string} taskId
 * @param {string} name
 */
export function buildFileUrl(baseUrl, taskId, name) {
  const id = assertSegment(taskId, TASK_ID_PATTERN, "taskId");
  const file = assertSegment(name, FILE_NAME_PATTERN, "file name");
  return buildAgentUrl(baseUrl, undefined, `${FILES_PATH}/${encodeURIComponent(id)}/${encodeURIComponent(file)}`);
}

/**
 * Uploads a file into a task's staging area: `POST /files/{taskId}/{name}`.
 *
 * Callable as `sendFile(baseUrl, options)` or `sendFile({ baseUrl, ...options })`.
 * `content` may be a string (UTF-8), `Buffer`, or `Uint8Array` (max 8 MiB).
 * When `pinnedOrigin` is given, the call is refused unless `baseUrl` has the same origin,
 * so credentials from `headers` cannot leak to another host.
 *
 * @param {string | URL | Record<string, any>} baseUrlOrOptions
 * @param {{
 *   taskId: string;
 *   name: string;
 *   content: string | Uint8Array;
 *   contentType?: string;
 *   pinnedOrigin?: string | URL;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} [maybeOptions]
 * @returns {Promise<{ taskId: string; name: string; size: number; status: number; response: unknown; url: string }>}
 */
export async function sendFile(baseUrlOrOptions, maybeOptions) {
  const options = withBaseUrl(baseUrlOrOptions, maybeOptions);
  assertPinnedOrigin(options.baseUrl, options.pinnedOrigin);
  const url = buildFileUrl(options.baseUrl, options.taskId, options.name);
  const content = options.content;
  if (typeof content !== "string" && !(content instanceof Uint8Array)) {
    throw new A2AError("content must be a string or Uint8Array");
  }
  const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  if (body.byteLength > MAX_FILE_BYTES) {
    throw new A2AError(`File of ${body.byteLength} bytes exceeds limit of ${MAX_FILE_BYTES} bytes`);
  }
  const contentType = options.contentType ?? "application/octet-stream";
  const { status, text } = await fetchCapped(url, {
    method: "POST",
    headers: mergeHeaders(options.headers, { "content-type": contentType, accept: "application/json" }),
    body,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    maxBytes: MAX_RPC_BODY_BYTES,
    fetchImpl: options.fetchImpl,
  });
  if (status < 200 || status >= 300) {
    throw new A2AError(`File upload to ${redactUrl(url)} failed with HTTP ${status}: ${snippet(text) || "(no body)"}`, {
      status,
    });
  }
  let response = null;
  if (text.trim()) {
    try {
      response = JSON.parse(text);
    } catch {
      response = text;
    }
  }
  return { taskId: options.taskId, name: options.name, size: body.byteLength, status, response, url: redactUrl(url) };
}

export const PATCHES_PATH = "/patches";
export const MAX_PATCH_UPLOAD_BYTES = 256 * 1024;

/**
 * Uploads a screened unified diff before a coding handoff turn: `POST <rpcBase>/patches` with a
 * JSON body `{ baseCommit, branch, repo?, sha256, bytes, patch }`. The caller is responsible for
 * screening the patch first; this function enforces only the size bound and origin pinning and
 * returns the parsed JSON receipt for the caller to verify against its own digest.
 *
 * @param {{
 *   baseUrl: string | URL;
 *   agent?: string;
 *   pinnedOrigin?: string | URL;
 *   patch: string;
 *   baseCommit: string;
 *   branch: string;
 *   repo?: string;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} options
 * @returns {Promise<{ status: number; response: unknown; sha256: string; bytes: number; url: string }>}
 */
export async function sendPatch(options) {
  const { baseUrl, pinnedOrigin } = snapshotTarget(options.baseUrl, options.pinnedOrigin);
  assertPinnedOrigin(baseUrl, pinnedOrigin);
  const url = buildAgentUrl(baseUrl, options.agent, PATCHES_PATH);
  if (typeof options.patch !== "string" || !options.patch.trim()) throw new A2AError("patch must be a non-empty string");
  if (typeof options.baseCommit !== "string" || !/^[0-9a-f]{40}$/.test(options.baseCommit)) throw new A2AError("baseCommit must be a full commit id");
  if (typeof options.branch !== "string" || !options.branch.trim()) throw new A2AError("branch must be a non-empty string");
  const patchBytes = Buffer.from(options.patch, "utf8");
  if (patchBytes.byteLength > MAX_PATCH_UPLOAD_BYTES) {
    throw new A2AError(`Patch of ${patchBytes.byteLength} bytes exceeds limit of ${MAX_PATCH_UPLOAD_BYTES} bytes`);
  }
  const sha256 = createHash("sha256").update(patchBytes).digest("hex");
  const body = JSON.stringify({
    baseCommit: options.baseCommit,
    branch: options.branch,
    ...(options.repo ? { repo: options.repo } : {}),
    sha256,
    bytes: patchBytes.byteLength,
    patch: options.patch,
  });
  const { status, text } = await fetchCapped(url, {
    method: "POST",
    headers: mergeHeaders(options.headers, { "content-type": "application/json", accept: "application/json" }),
    body,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    maxBytes: MAX_AGENT_CARD_BYTES,
    fetchImpl: options.fetchImpl,
  });
  if (status < 200 || status >= 300) {
    throw new A2AError(`Patch upload to ${redactUrl(url)} failed with HTTP ${status}`, { status });
  }
  let response;
  try {
    response = JSON.parse(text);
  } catch {
    throw new A2AError(`Patch upload to ${redactUrl(url)} returned malformed JSON (HTTP ${status})`, { status });
  }
  return { status, response, sha256, bytes: patchBytes.byteLength, url: redactUrl(url) };
}

/**
 * Downloads a staged task file: `GET /files/{taskId}/{name}` (max 8 MiB).
 *
 * Callable as `getFile(baseUrl, options)` or `getFile({ baseUrl, ...options })`.
 *
 * @param {string | URL | Record<string, any>} baseUrlOrOptions
 * @param {{
 *   taskId: string;
 *   name: string;
 *   pinnedOrigin?: string | URL;
 *   headers?: Record<string, string>;
 *   signal?: AbortSignal;
 *   timeoutMs?: number;
 *   fetchImpl?: typeof fetch;
 * }} [maybeOptions]
 * @returns {Promise<{ taskId: string; name: string; size: number; contentType: string; content: Buffer; text: string; url: string }>}
 */
export async function getFile(baseUrlOrOptions, maybeOptions) {
  const options = withBaseUrl(baseUrlOrOptions, maybeOptions);
  assertPinnedOrigin(options.baseUrl, options.pinnedOrigin);
  const url = buildFileUrl(options.baseUrl, options.taskId, options.name);
  const { status, headers, text, bytes } = await fetchCapped(url, {
    method: "GET",
    headers: mergeHeaders(options.headers, { accept: "*/*" }),
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    maxBytes: MAX_FILE_BYTES,
    fetchImpl: options.fetchImpl,
  });
  if (status === 404) {
    throw new A2AError(`File not found at ${redactUrl(url)} (HTTP 404)`, { status });
  }
  if (status < 200 || status >= 300) {
    throw new A2AError(`File download from ${redactUrl(url)} failed with HTTP ${status}: ${snippet(text) || "(no body)"}`, {
      status,
    });
  }
  return {
    taskId: options.taskId,
    name: options.name,
    size: bytes.byteLength,
    contentType: headers.get("content-type") ?? "application/octet-stream",
    content: bytes,
    text,
    url: redactUrl(url),
  };
}
