/**
 * Pi extension: tools for talking to A2A-compatible agents.
 *
 * Standard mode registers thirteen tools (plus `/a2a` when supported):
 * - a2a_gateways — list configured named A2A gateways (without exposing helper commands/secrets)
 * - a2a_agents   — discover Agent Cards
 * - a2a_card     — fetch one agent's card (`agent` routes to /a2a/<agent>)
 * - a2a_send     — start a conversation (message/send or message/stream)
 * - a2a_status   — tasks/get
 * - a2a_reply    — continue an `input-required` task (message/send with taskId)
 * - a2a_cancel   — tasks/cancel
 * - a2a_list_tasks / a2a_subscribe — list and attach to tasks
 * - a2a_get_task / a2a_cancel_task — tasks/get and tasks/cancel
 * - a2a_send_file / a2a_get_file   — POST/GET /files/{task_id}/{name}
 *
 * Configuration comes from the environment and optional user-level config file:
 * - PI_A2A_CONFIG          optional path to JSON gateway config (defaults to
 *                          $PI_CODING_AGENT_DIR/a2a.json or $HOME/.pi/agent/a2a.json)
 * - PI_A2A_GATEWAY         optional default named gateway from config
 * - PI_A2A_URL             legacy default HTTPS base URL of a single A2A gateway
 * - PI_A2A_HEADERS_HELPER  optional command producing `authorization` /
 *                          `x-goog-iap-jwt-assertion` headers (JSON object or
 *                          `Header: value` lines on stdout)
 * - PI_A2A_AGENT           optional default agent name for legacy single-gateway mode
 * - PI_A2A_PROTOCOL        optional wire protocol (`auto`, `0.3`, or `1.0`) for legacy mode
 * - PI_A2A_TIMEOUT_MS      optional default request timeout in milliseconds (1–3600000)
 *
 * Header values and helper commands are never accepted from tool parameters, so
 * the model cannot inject credentials or run arbitrary helper commands.
 */

import { dirname } from "node:path";
import { stripVTControlCharacters } from "node:util";

import {
  DEFAULT_STREAM_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  assertTaskIdentifier,
  attachTask,
  buildRpcUrl,
  cancelTask,
  discoverAgents,
  getAgentCard,
  getFile,
  getTask,
  isStreamingRefusal,
  listTasks,
  newId,
  textFromParts,
  normalizeProtocol,
  normalizeTaskState,
  normalizeTimeoutMs,
  sendFile,
  sendMessage,
  sendPatch,
  A2AError,
  JsonRpcError,
  REPLY_WITHHELD,
} from "./client.mjs";
import {
  ENV_CONFIG,
  ENV_CONTEXT_ID,
  ENV_SESSION_MODE,
  ENV_GATEWAY,
  GATEWAY_NAME_PATTERN,
  MAX_CONFIG_BYTES,
  loadGatewayConfig,
  normalizeGatewayUrl,
  resolveSessionMode,
  snapshotRestrictedGateway,
  validateGatewayConfig,
  validateGatewayName,
} from "./gateways.mjs";
import { HEADERS_HELPER_TIMEOUT_MS, HeadersHelperError, resolveHeaders } from "./headers-helper.mjs";
import {
  assertCleanWorkingTree,
  assertPatchSize,
  buildSessionLink,
  captureWorkingTree,
  createPullWorktree,
  extractPatchArtifact,
  formatPatchPreview,
  parseHandoffArgs,
  patchDigest,
  scanPatchForSecrets,
  validatePatchPaths,
  validatePatchReceipt,
} from "./handoff.mjs";

export const ENV_URL = "PI_A2A_URL";
export const ENV_HEADERS_HELPER = "PI_A2A_HEADERS_HELPER";
export const ENV_AGENT = "PI_A2A_AGENT";
export const ENV_PROTOCOL = "PI_A2A_PROTOCOL";
export const ENV_TIMEOUT_MS = "PI_A2A_TIMEOUT_MS";
export { ENV_CONFIG, ENV_CONTEXT_ID, ENV_GATEWAY, ENV_SESSION_MODE, GATEWAY_NAME_PATTERN, MAX_CONFIG_BYTES, loadGatewayConfig, validateGatewayConfig };

/**
 * @typedef {import("./gateways.mjs").GatewayInput} GatewayInput
 * @typedef {import("./gateways.mjs").ResolvedGateway} ResolvedGateway
 * @typedef {import("./gateways.mjs").LoadedGatewayConfig} LoadedGatewayConfig
 */

/**
 * @typedef {{
 *   baseUrl?: string;
 *   headersHelper?: string | string[];
 *   agent?: string;
 *   rootEndpoint?: boolean;
 *   protocol?: "auto" | "0.3" | "1.0";
 *   timeoutMs?: number;
 *   gateway?: string;
 *   gateways?: Record<string, GatewayInput>;
 *   sessionMode?: import("./gateways.mjs").SessionMode;
 *   contextId?: string;
 *   allowLoopbackInRestrictedModeForTest?: boolean;
 *   repoDir?: string;
 *   gitleaksCommand?: readonly string[];
 *   pullWorktreeDir?: string;
 *   env?: NodeJS.ProcessEnv;
 *   fetchImpl?: typeof fetch;
 * }} PiA2aOptions
 */

/**
 * Reads the extension configuration from the environment.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function readConfig(env = process.env) {
  const trim = (/** @type {string | undefined} */ value) => (value && value.trim() ? value.trim() : undefined);
  return {
    baseUrl: trim(env[ENV_URL]),
    headersHelper: trim(env[ENV_HEADERS_HELPER]),
    agent: trim(env[ENV_AGENT]),
    protocol: trim(env[ENV_PROTOCOL]),
    timeoutMs: trim(env[ENV_TIMEOUT_MS]),
    configPath: trim(env[ENV_CONFIG]),
    gateway: trim(env[ENV_GATEWAY]),
  };
}

const gatewayProperty = {
  type: "string",
  description: `Named A2A gateway from a2a.json (or ${ENV_CONFIG}). Call a2a_gateways to list available gateways.`,
};
const urlProperty = {
  type: "string",
  description: `A2A gateway base URL (https://…). Defaults to ${ENV_URL}; omit when targeting a named gateway.`,
};
const agentProperty = {
  type: "string",
  description: `Agent name under /a2a/{agent}. Omit to use the gateway's default agent, ${ENV_AGENT}, or the root agent.`,
};
const fileNameProperty = {
  type: "string",
  description: "Single-segment file name (letters, digits, '.', '_', '-'); no slashes or '..'.",
};
const taskIdProperty = { type: "string", description: "Task id returned by a2a_send / a2a_reply." };
const contextIdProperty = { type: "string", description: "Optional contextId to keep related tasks together." };
const streamProperty = {
  type: "boolean",
  description: "Use streaming (message/stream or SendStreamingMessage over SSE) instead of a blocking request. Default false.",
};
const routeProperties = { gateway: gatewayProperty, agent: agentProperty, url: urlProperty };
const listTaskProperties = {
  context_id: contextIdProperty,
  status: { type: "string", enum: ["submitted", "working", "input-required", "auth-required", "completed", "failed", "canceled", "rejected"] },
  page_size: { type: "integer", minimum: 1, maximum: 100 },
  page_token: { type: "string", description: "Opaque page token from an earlier list call (maximum 1024 bytes)." },
  include_artifacts: { type: "boolean", description: "Include bounded artifact text in the list summaries." },
};
const attachTaskIdProperty = { type: "string", description: "Explicit task ID to look up." };
const timeoutMsProperty = {
  type: "integer",
  minimum: 1,
  maximum: MAX_TIMEOUT_MS,
  description: `Optional request timeout in milliseconds (1–${MAX_TIMEOUT_MS}). Overrides ${ENV_TIMEOUT_MS} and the default (${DEFAULT_TIMEOUT_MS} ms blocking, ${DEFAULT_STREAM_TIMEOUT_MS} ms streaming).`,
};

/**
 * Formats a normalized task result for the model.
 *
 * @param {{ taskId?: string; contextId?: string; state: string; text: string; error?: string }} result
 * @param {string} heading
 * @param {string} [gateway]
 */
export function formatResult(result, heading, gateway) {
  const lines = [heading];
  lines.push(`state: ${result.state}`);
  if (gateway) lines.push(`gateway: ${gateway}`);
  if (result.taskId) lines.push(`taskId: ${result.taskId}`);
  if (result.contextId) lines.push(`contextId: ${result.contextId}`);
  if (result.error) lines.push(`error: ${result.error}`);
  if (result.state === "input-required") {
    lines.push(
      gateway
        ? `The agent needs more input. Continue with a2a_reply using this taskId and gateway="${gateway}".`
        : "The agent needs more input. Continue with a2a_reply using this taskId.",
    );
  } else if (result.state === "reply_withheld") {
    lines.push("The agent withheld its reply (policy or safety filter). Do not retry with the same content.");
  }
  if (result.text) {
    lines.push("", result.text);
  }
  return lines.join("\n");
}

/**
 * Formats a single Agent Card summary for the model.
 *
 * @param {{ agent?: string; name: string; description?: string; version?: string; protocolVersion?: string; streaming: boolean; cardUrl: string; skills: Array<{ id?: string; name?: string; description?: string }> }} summary
 * @param {string} [gateway]
 */
export function formatCard(summary, gateway) {
  const lines = [`A2A agent card: ${summary.agent ? `${summary.agent} — ` : ""}${summary.name}${summary.version ? ` v${summary.version}` : ""}`];
  if (gateway) lines.push(`gateway: ${gateway}`);
  if (summary.protocolVersion) lines.push(`protocolVersion: ${summary.protocolVersion}`);
  lines.push(`streaming: ${summary.streaming}`);
  if (summary.description) lines.push(summary.description);
  for (const skill of summary.skills.slice(0, 50)) {
    lines.push(`• ${skill.name ?? skill.id}${skill.description ? `: ${skill.description}` : ""}`);
  }
  return lines.join("\n");
}

/**
 * Formats discovery output for the model.
 *
 * @param {Awaited<ReturnType<typeof discoverAgents>>} discovery
 * @param {string} [gateway]
 */
export function formatAgents(discovery, gateway) {
  const lines = [`A2A agents at ${discovery.baseUrl}`];
  if (gateway) lines.push(`gateway: ${gateway}`);
  for (const agent of discovery.agents) {
    const label = agent.agent ? `${agent.agent} — ${agent.name}` : `${agent.name} (root)`;
    lines.push(`- ${label}${agent.version ? ` v${agent.version}` : ""}${agent.streaming ? " [streaming]" : ""}`);
    if (agent.description) lines.push(`  ${agent.description}`);
    for (const skill of agent.skills.slice(0, 20)) {
      lines.push(`  • ${skill.name ?? skill.id}${skill.description ? `: ${skill.description}` : ""}`);
    }
  }
  if (discovery.errors.length) {
    lines.push("", `warnings: ${discovery.errors.join("; ")}`);
  }
  return lines.join("\n");
}

/**
 * Formats configured gateway inventory without revealing helper commands or credentials.
 *
 * @param {{
 *   activeDefault: { kind: "named"; name: string } | { kind: "legacy" } | { kind: "none" };
 *   gateways: Array<{ name: string; url: string; agent?: string; rootEndpoint?: boolean; protocol?: "auto" | "0.3" | "1.0"; description?: string; auth: "configured" | "none"; isDefault: boolean }>;
 *   legacy?: { url: string; agent?: string; protocol?: "auto" | "0.3" | "1.0"; auth: "configured" | "none"; isDefault: boolean };
 * }} summary
 */
export function formatGateways(summary) {
  const lines = [];
  if (summary.gateways.length === 0) {
    lines.push("No named A2A gateways configured.");
  } else {
    lines.push("Configured A2A gateways:");
    for (const gw of summary.gateways) {
      const meta = [];
      if (gw.agent) meta.push(`agent: ${gw.agent}`);
      if (gw.rootEndpoint) meta.push("rootEndpoint: true");
      if (gw.protocol) meta.push(`protocol: ${gw.protocol}`);
      meta.push(`auth: ${gw.auth}`);
      const suffix = gw.description ? ` — ${gw.description}` : "";
      lines.push(`- ${gw.name}${gw.isDefault ? " (default)" : ""}: ${gw.url} (${meta.join(", ")})${suffix}`);
    }
  }
  if (summary.legacy) {
    const meta = [];
    if (summary.legacy.agent) meta.push(`agent: ${summary.legacy.agent}`);
    if (summary.legacy.protocol) meta.push(`protocol: ${summary.legacy.protocol}`);
    meta.push(`auth: ${summary.legacy.auth}`);
    lines.push(
      `Legacy single-gateway (${ENV_URL})${summary.legacy.isDefault ? " (default)" : ""}: ${summary.legacy.url} (${meta.join(", ")})`,
    );
  }
  return lines.join("\n");
}

/**
 * Sanitizes a legacy URL for display in `a2a_gateways` (strips userinfo, query, and fragment).
 *
 * @param {string} rawUrl
 * @returns {string}
 */
function sanitizeDisplayUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return "(invalid URL)";
  }
}

const SLASH_USAGE = "Usage: /a2a [-g <gateway>] [@agent | --agent <agent>] [--context <contextId>] [--no-stream] [--] <message> | /a2a card [-g <gateway>] [@agent | --agent <agent>] | /a2a gateways | /a2a handoff … | /a2a attach … | /a2a pull …";
const SLASH_NO_STREAM_FLAG = "--no-stream";
/** Custom entry type of a `/a2a` result kept in the session transcript (`pi.appendEntry`). */
const SLASH_ENTRY_TYPE = "pi-a2a-slash-result";
/** Bounds on a stored and rendered `/a2a` result; a longer one loses its middle and is marked. */
const SLASH_ENTRY_HEAD_CHARS = 24_000;
const SLASH_ENTRY_TAIL_CHARS = 8_000;
const SLASH_ENTRY_HEAD_LINES = 300;
const SLASH_ENTRY_TAIL_LINES = 100;
const SLASH_ENTRY_CUT_MARK = "… A2A result truncated for the transcript …";

/**
 * Cuts the middle out of a `/a2a` result that exceeds the entry bounds and marks the cut. The start
 * and the end are kept because the locally generated lines of a result (heading and ids first;
 * session handle, apply command, or worktree last) are there, around the remote text.
 *
 * @param {string} text
 */
export function boundSlashEntryText(text) {
  const maxChars = SLASH_ENTRY_HEAD_CHARS + SLASH_ENTRY_TAIL_CHARS + SLASH_ENTRY_CUT_MARK.length + 2;
  const maxLines = SLASH_ENTRY_HEAD_LINES + SLASH_ENTRY_TAIL_LINES + 1;
  let head, tail;
  if (text.length > maxChars) {
    head = text.slice(0, SLASH_ENTRY_HEAD_CHARS);
    tail = text.slice(-SLASH_ENTRY_TAIL_CHARS);
  } else {
    const lines = text.split("\n");
    if (lines.length <= maxLines) return text;
    head = lines.slice(0, SLASH_ENTRY_HEAD_LINES).join("\n").slice(0, SLASH_ENTRY_HEAD_CHARS);
    tail = lines.slice(-SLASH_ENTRY_TAIL_LINES).join("\n").slice(-SLASH_ENTRY_TAIL_CHARS);
  }
  // The result is within both bounds, so bounding it again returns it unchanged.
  head = head.split("\n").slice(0, SLASH_ENTRY_HEAD_LINES).join("\n");
  tail = tail.split("\n").slice(-SLASH_ENTRY_TAIL_LINES).join("\n");
  return `${head}\n${SLASH_ENTRY_CUT_MARK}\n${tail}`;
}

/** Footer status key for `/a2a` progress (`ctx.ui.setStatus`). */
const SLASH_STATUS_KEY = "pi-a2a";
const SLASH_STATUS_TICK_MS = 1000;
const CONTEXT_MISMATCH_ERROR = "SendMessage returned a mismatching contextId";
const CONTEXT_UNCONFIRMED_ERROR = "SendMessage did not confirm the requested contextId";
const WITHHELD_UNCONFIRMED_NOTICE = "Agent withheld its reply before confirming the requested contextId";

/**
 * Classifies a failed request from what this client observed alone: a local timeout, an HTTP
 * error status, or nothing. Never the error's own message, a response body, or a taskId.
 *
 * @param {unknown} err
 */
function observedRequestOutcome(err) {
  const info = err instanceof A2AError ? err : undefined;
  const status = info?.status;
  return info && !(info instanceof JsonRpcError) && status === undefined && info.reason === "timed_out" ? "timed out"
    : typeof status === "number" && status >= 400 && status <= 599 ? `failed with HTTP ${status}`
    : "failed";
}

/**
 * Describes a `/a2a --context` send that failed before the server confirmed the requested context.
 * Nothing the failure carries is verified as that context's, so the notice is built only from
 * `observedRequestOutcome`.
 *
 * @param {unknown} err
 */
function unconfirmedSendError(err) {
  return new A2AError(`SendMessage ${observedRequestOutcome(err)} before the server confirmed the requested contextId`);
}

/**
 * Replaces a failed `/a2a pull` request error with a fixed local notice whenever the error may
 * carry remote text (a JSON-RPC error envelope or an HTTP response) or is this client's own
 * timeout, keeping only the HTTP status or timeout classification. Other errors this client raised
 * itself, such as a listed task failing validation, are returned unchanged.
 *
 * @param {string} notice  Fixed local description, e.g. `Failed to list tasks for /a2a pull`.
 * @param {string} method  The RPC method, named for the operator.
 * @param {unknown} err
 */
function pullRequestFailure(notice, method, err) {
  if (!(err instanceof A2AError)) return err;
  const remote = err instanceof JsonRpcError || err.status !== undefined;
  const timedOut = !remote && err.reason === "timed_out";
  if (!remote && !timedOut) return err;
  return new A2AError(`${notice}: ${method} ${observedRequestOutcome(err)}`, { ...(timedOut ? { reason: "timed_out" } : {}), ...(err.status === undefined ? {} : { status: err.status }) });
}

/**
 * Parses the leading `/a2a` options, leaving the rest as free-text message content.
 * `stream` is present (and `false`) only when `--no-stream` was given; sends stream by default.
 *
 * @param {string | undefined} args
 * @returns {{ kind: "gateways" } | { kind: "card"; gateway?: string; agent?: string } | { kind: "send"; gateway?: string; agent?: string; contextId?: string; stream?: false; message: string } | import("./handoff.mjs").HandoffArgs | import("./handoff.mjs").AttachArgs | import("./handoff.mjs").PullArgs | { kind: "help"; message: string } | { kind: "error"; message: string }}
 */
export function parseSlashArgs(args) {
  let rest = (args ?? "").trim();
  if (rest === "--help" || rest === "-h") return { kind: "help", message: SLASH_USAGE };
  if (rest === "gateways") return { kind: "gateways" };
  const subcommand = /^(handoff|attach|pull)(?=\s|$)/.exec(rest)?.[1];
  if (subcommand) return parseHandoffArgs(/** @type {"handoff" | "attach" | "pull"} */ (subcommand), rest.slice(subcommand.length));

  /** @type {string | undefined} */
  let gateway, agent, contextId;
  let wantsCard = false;
  let noStream = false;
  while (rest) {
    if (/^--(?=\s|$)/.test(rest)) {
      rest = rest.slice(2).trim();
      break;
    }
    if (!wantsCard && !agent && !contextId && !noStream && /^card(?:\s|$)/.test(rest)) {
      wantsCard = true;
      rest = rest.slice(4).trim();
      continue;
    }
    if (/^--no-stream(?=\s|$)/.test(rest)) {
      if (wantsCard || noStream) return { kind: "error", message: `Specify ${SLASH_NO_STREAM_FLAG} once, and only for a message.` };
      noStream = true;
      rest = rest.slice(SLASH_NO_STREAM_FLAG.length).trim();
      continue;
    }
    const flag = /^(-g|--gateway|--agent|--context)(?=\s|$)/.exec(rest)?.[1];
    if (flag) {
      const match = /^\s+(\S+)/.exec(rest.slice(flag.length));
      const value = match?.[1];
      if (flag === "--context") {
        if (wantsCard || contextId !== undefined || !value || value.startsWith("-")) {
          return { kind: "error", message: "Specify one valid --context <contextId> for a message." };
        }
        try {
          contextId = assertTaskIdentifier(value, "contextId");
        } catch {
          return { kind: "error", message: "Invalid --context: expected a contextId of 1–256 letters, digits, or . _ : -" };
        }
      } else if (flag === "--agent") {
        if (agent || !value || !GATEWAY_NAME_PATTERN.test(value)) {
          return { kind: "error", message: "Specify one valid --agent <agent>." };
        }
        agent = value;
      } else {
        if (!value || gateway) return { kind: "error", message: SLASH_USAGE };
        if (!GATEWAY_NAME_PATTERN.test(value)) {
          return { kind: "error", message: `Invalid gateway name "${value}": must be 1-63 lowercase letters, digits, or '-'` };
        }
        gateway = value;
      }
      rest = rest.slice(flag.length + (match?.[0].length ?? 0)).trim();
      continue;
    }
    if (/^(?:--|-[A-Za-z])/.test(rest)) {
      return { kind: "error", message: `Unknown /a2a option. Use -- before a message that starts with an option. ${SLASH_USAGE}` };
    }
    const agentMatch = !agent && /^@(\S+)(?:\s+|$)/.exec(rest);
    if (!agentMatch) break;
    agent = agentMatch[1];
    rest = rest.slice(agentMatch[0].length).trim();
  }

  if (wantsCard) return { kind: "card", gateway, agent };
  if (!rest) return { kind: "error", message: SLASH_USAGE };
  return { kind: "send", gateway, agent, ...(contextId === undefined ? {} : { contextId }), ...(noStream ? { stream: /** @type {const} */ (false) } : {}), message: rest };
}

/**
 * Names the `/a2a` route in status text from local route names only, never URLs or remote text.
 *
 * @param {string | undefined} gateway
 * @param {string | undefined} agent
 */
function slashTarget(gateway, agent) {
  return safeTerminalText([gateway, agent && `@${agent}`].filter(Boolean).join(" ")).replace(/\s+/g, " ").trim() || "default route";
}

const CODING_HUMAN_ONLY = "coding_requires_human_a2a";
const CODING_DISPATCH_ERROR = "Coding turns require human /a2a dispatch with --context <contextId>; a2a_send and a2a_reply cannot dispatch to coding routes.";

/** @typedef {(baseUrl: string, agent: string | undefined, entry?: ResolvedGateway) => void} CheckDispatchRoute */
/** @typedef {(baseUrl: string, agent: string | undefined, entry: ResolvedGateway | undefined, gateways: readonly ResolvedGateway[]) => void} DispatchPolicy */

/** @param {string} baseUrl @param {string | undefined} agent */
function normalizedRpcEndpoint(baseUrl, agent) {
  const { protocol, hostname, port, pathname } = new URL(buildRpcUrl(baseUrl, agent));
  const host = hostname.replace(/\.$/, "");
  const canonicalHost = ["localhost", "127.0.0.1", "[::1]"].includes(host) ? "localhost" : host;
  // URL.port omits default ports; keep the scheme and any non-default port.
  const origin = `${protocol}//${canonicalHost}${port ? `:${port}` : ""}`;

  // Each replacement shortens the path. Malformed escapes stay literal and do not hide valid ones.
  let decoded = pathname;
  let previous;
  do {
    previous = decoded;
    decoded = previous.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  } while (decoded.length < previous.length);

  const rawSegments = decoded.replace(/\\/g, "/").toLowerCase().split(/\/+/).filter(Boolean);
  const segments = [];
  // Resolve dot segments as path text: decoded '?' and '#' are not URL delimiters here.
  for (const segment of rawSegments) {
    if (segment === "..") segments.pop();
    else if (segment !== ".") segments.push(segment);
  }
  return {
    origin,
    path: segments.length ? `/${segments.join("/")}` : "",
    rawPath: rawSegments.length ? `/${rawSegments.join("/")}` : "",
    rawSegments,
    segments,
  };
}

/** @param {string[]} segments */
function hasCodingPath(segments) {
  const a2a = segments.indexOf("a2a");
  return a2a !== -1 && segments.includes("coding", a2a + 1);
}

// This protects Pi's model-callable dispatch only. A2A ingress cannot tell a
// human /a2a request from a model tool request with the same credentials.
/**
 * @param {string} baseUrl
 * @param {string | undefined} agent
 * @param {ResolvedGateway | undefined} entry
 * @param {readonly ResolvedGateway[]} gateways
 */
function isCodingRoute(baseUrl, agent, entry, gateways) {
  if (entry?.coding || entry?.humanOnly || agent === "coding") return true;
  const endpoint = normalizedRpcEndpoint(baseUrl, agent);
  // URL parsing already resolves ordinary dot segments. A surviving ".." uses an ambiguous encoding.
  if (endpoint.rawSegments.includes("..")) return true;
  if (hasCodingPath(endpoint.rawSegments) || hasCodingPath(endpoint.segments)) return true;
  return gateways.some((gateway) => {
    if (!gateway.coding && !gateway.humanOnly) return false;
    const marked = normalizedRpcEndpoint(gateway.url, gateway.agent);
    return marked.origin === endpoint.origin && [endpoint.path, endpoint.rawPath].some((path) =>
      path === marked.path || (!gateway.agent && !gateway.rootEndpoint && path.startsWith(`${marked.path}/a2a/`)));
  });
}

/** @type {DispatchPolicy} */
function assertModelDispatchRoute(baseUrl, agent, entry, gateways) {
  if (isCodingRoute(baseUrl, agent, entry, gateways)) throw new A2AError(CODING_DISPATCH_ERROR, { reason: CODING_HUMAN_ONLY });
}

/** @type {DispatchPolicy} */
function requireCodingContext(baseUrl, agent, entry, gateways) {
  if (isCodingRoute(baseUrl, agent, entry, gateways)) throw new A2AError("To continue a coding session, use /a2a --context <contextId> with its existing contextId.");
}

const MAX_PROGRESS_ENTRIES = 30;
const MAX_PROGRESS_LINE_LENGTH = 240;
const COLLAPSED_PROGRESS_ENTRIES = 3;
const COLLAPSED_RESULT_LINES = 8;

/**
 * Strip terminal sequences and remaining controls before displaying remote text.
 * Keep newlines for final replies; progress entries are flattened separately.
 *
 * @param {string} text
 */
function safeTerminalText(text) {
  return stripVTControlCharacters(text)
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, "");
}

/**
 * @typedef {{ render(width: number): readonly string[]; invalidate(): void }} TextComponent
 * @typedef {(text: string) => TextComponent} CreateTextComponent
 * @typedef {{ content: Array<{ type: "text"; text: string }>; details?: { progress?: string[] } | null }} MessageToolUpdate
 */

/**
 * Renders a `/a2a` result entry. The text came from a remote agent: it is shown through
 * `safeTerminalText` and never interpreted. An entry of another shape renders as a fixed notice.
 *
 * @param {CreateTextComponent} createText
 */
function createSlashEntryRenderer(createText) {
  /**
   * @param {{ data?: unknown }} entry
   * @param {unknown} _options
   * @param {{ fg: (color: "error" | "toolOutput" | "muted", text: string) => string }} theme
   */
  return (entry, _options, theme) => {
    const data = /** @type {{ text?: unknown; isError?: unknown } | undefined} */ (entry?.data);
    if (typeof data?.text !== "string") return createText(theme.fg("muted", "A2A result unavailable"));
    const color = data.isError === true ? "error" : "toolOutput";
    return createText(safeTerminalText(boundSlashEntryText(data.text)).split("\n").map((line) => theme.fg(color, line)).join("\n"));
  };
}

/** @param {CreateTextComponent} createText */
function createMessageResultRenderer(createText) {
  /**
   * @param {MessageToolUpdate} result
   * @param {{ expanded: boolean; isPartial: boolean }} options
   * @param {{ fg: (color: "warning" | "muted" | "error" | "toolOutput", text: string) => string }} theme
   * @param {{ isError?: boolean }} [context]
   */
  return (result, { expanded, isPartial }, theme, context) => {
    const progress = result.details?.progress ?? [];
    const lines = [];
    if (isPartial || (expanded && progress.length)) {
      lines.push(theme.fg(isPartial ? "warning" : "muted", isPartial ? "Streaming A2A response…" : "Recent A2A progress"));
      const visible = expanded ? progress : progress.slice(-COLLAPSED_PROGRESS_ENTRIES);
      const hidden = progress.length - visible.length;
      if (hidden) lines.push(theme.fg("muted", `… ${hidden} earlier updates`));
      for (const line of visible) lines.push(theme.fg("toolOutput", safeTerminalText(line)));
    }
    if (!isPartial) {
      if (lines.length) lines.push("");
      const output = safeTerminalText(result.content.map(({ text }) => text).join("\n")).split("\n");
      const visible = expanded ? output : output.slice(0, COLLAPSED_RESULT_LINES);
      for (const line of visible) lines.push(theme.fg(context?.isError ? "error" : "toolOutput", line));
      if (visible.length < output.length) lines.push(theme.fg("muted", `… ${output.length - visible.length} more lines`));
    }
    return createText(lines.join("\n"));
  };
}

/**
 * Wraps a tool body with uniform error handling.
 *
 * @template T
 * @param {() => Promise<{ text: string; details: T }>} run
 * @returns {Promise<{ content: Array<{ type: "text"; text: string }>; details: T | { error: string; taskId?: string }; isError?: boolean }>}
 */
async function guard(run) {
  try {
    const { text, details } = await run();
    return { content: [{ type: "text", text }], details };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const prefix = err instanceof A2AError ? "A2A error" : "Error";
    const taskId = err instanceof A2AError ? err.taskId : undefined;
    const followUp = taskId ? "\nThe task may still be running. Use a2a_status or a2a_cancel with this taskId and the same gateway and agent." : "";
    return {
      content: [{ type: "text", text: `${prefix}: ${message}${followUp}` }],
      details: { error: message, ...(taskId ? { taskId } : {}) },
      isError: true,
    };
  }
}

const MAX_TASK_EXTRACT_CHARS = 4096;

function boundedText(/** @type {string} */ text) {
  return { text: text.slice(0, MAX_TASK_EXTRACT_CHARS), truncated: text.length > MAX_TASK_EXTRACT_CHARS };
}

/** @param {{ taskId?: string; contextId?: string; state: string }} task */
function taskReceipt(task, restricted = false) {
  return {
    taskId: assertTaskIdentifier(task.taskId, "taskId", restricted),
    contextId: assertTaskIdentifier(task.contextId, "contextId", restricted),
    state: task.state,
  };
}

/** @param {Record<string, any>} params */
function listFilters(params) {
  return { contextId: params.context_id, status: params.status, pageSize: params.page_size,
    pageToken: params.page_token, includeArtifacts: params.include_artifacts };
}

/** @param {Awaited<ReturnType<typeof listTasks>>} page */
function listExtract(page, includeArtifacts = false, restricted = false) {
  return {
    tasks: page.tasks.map((task) => {
      const receipt = taskReceipt(task, restricted);
      // The list tool never surfaces status messages or history, even if the server includes them.
      const raw = /** @type {{ status?: unknown; kind?: unknown; task?: { artifacts?: unknown[] }; artifacts?: unknown[] }} */ (task.raw);
      const artifacts = ((raw.status || raw.kind ? raw : raw.task ?? raw).artifacts ?? []);
      const text = includeArtifacts ? artifacts.map((artifact) => textFromParts(/** @type {any} */ (artifact)?.parts)).filter(Boolean).join("\n") : "";
      return { ...receipt, ...boundedText(text) };
    }),
    nextPageToken: page.nextPageToken,
  };
}

/** @param {Record<string, unknown>} details */
function structured(details, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(details) }], details, ...(isError ? { isError: true } : {}) };
}

/** @param {number} timeoutMs */
function toolDeadline(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new A2AError(`A2A request timed out after ${timeoutMs} ms`, { reason: "timed_out" });
    return remaining;
  };
}

class GatewayTransportError extends Error {}

/**
 * Resolve a fresh assertion for each wire request, not for the entire List/Get/Subscribe operation.
 * @param {{ command: string | string[]; env: NodeJS.ProcessEnv; cwd?: string; origin: string;
 *   remaining: () => number; fetchImpl?: typeof fetch; verifyHelper?: () => void }} auth
 * @returns {typeof fetch}
 */
function authenticatedFetch(auth) {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin !== auth.origin || init?.redirect !== "error") {
      throw new A2AError("Refusing to resolve A2A credentials for an unpinned request");
    }
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    auth.verifyHelper?.();
    const fresh = await resolveHeaders({ headersHelper: auth.command, env: auth.env, cwd: auth.cwd,
      timeoutMs: Math.min(HEADERS_HELPER_TIMEOUT_MS, auth.remaining()), signal });
    auth.remaining();
    signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(fresh)) headers.set(name, value);
    try {
      return await (auth.fetchImpl ?? fetch)(input, { ...init, headers });
    } catch (cause) {
      if (cause instanceof A2AError) throw cause;
      throw new GatewayTransportError("A2A gateway fetch failed", { cause });
    }
  };
}

/** @param {unknown} err */
function restrictedFailure(err) {
  // Attach preserves both errors for diagnostics; the failed GetTask determines the receipt.
  if (err instanceof A2AError && err.cause instanceof AggregateError) err = err.cause.errors[1];
  if (err instanceof JsonRpcError) {
    return structured({ errorCode: "rpc_error", ...(Number.isInteger(err.code) ? { rpcCode: err.code } : {}) }, true);
  }
  const cause = err instanceof A2AError ? err.cause : err;
  const reason = cause instanceof HeadersHelperError ? cause.code
    : err instanceof A2AError && err.status === undefined ? err.reason : undefined;
  const errorCode = reason === "aborted" || reason === "timed_out" || reason === CODING_HUMAN_ONLY ? reason
    : cause instanceof GatewayTransportError || (err instanceof A2AError && err.status !== undefined) ? "transport_error"
    : "request_failed";
  return structured({ errorCode }, true);
}

/**
 * @param {{ registerTool: (tool: Record<string, unknown>) => void }} pi
 * @param {ReturnType<typeof snapshotRestrictedGateway>} pinned
 * @param {number | undefined} defaultTimeout
 * @param {readonly ResolvedGateway[]} gateways
 */
function registerRestrictedTools(pi, pinned, defaultTimeout, gateways) {
  const { evidence, entry, agent, rootEndpoint, contextId } = pinned;
  const writer = evidence.sessionMode === "writer";
  const summary = Object.freeze({
    ...evidence,
    activeDefault: Object.freeze({ kind: "named", name: entry.name }),
    gateways: Object.freeze([Object.freeze({
      name: entry.name,
      url: entry.url,
      ...(agent !== undefined ? { agent } : {}),
      ...(rootEndpoint ? { rootEndpoint: true } : {}),
      protocol: "1.0",
      auth: "configured",
      isDefault: true,
    })]),
  });
  pi.registerTool({
    name: "a2a_gateways", label: "A2A Gateways", description: "Report the pinned gateway and its startup trust-anchor fingerprints.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() { return structured(summary); },
  });

  /**
   * @param {string} name
   * @param {string} label
   * @param {string} description
   * @param {Record<string, unknown>} properties
   * @param {string[]} required
   * @param {(params: Record<string, any>, conn: {
   *   baseUrl: string; pinnedOrigin: string; agent: string | undefined; protocol: "1.0"; restricted: true;
   *   signal?: AbortSignal; timeoutMs: number; fetchImpl: typeof fetch;
   * }) => Promise<ReturnType<typeof structured>>} run
   */
  function register(name, label, description, properties, required, run, streaming = false) {
    const allowed = { ...properties, timeout_ms: timeoutMsProperty };
    pi.registerTool({
      name, label, description, parameters: { type: "object", properties: allowed, required, additionalProperties: false },
      async execute(/** @type {string} */ _toolCallId, /** @type {Record<string, any>} */ params, /** @type {AbortSignal} */ signal) {
        try {
          // One restricted call gate: allowlist parameters and bind scope before auth or fetch.
          if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some((key) => !Object.hasOwn(allowed, key))) {
            return structured({ errorCode: "invalid_input" }, true);
          }
          params = { ...params };
          if (contextId !== undefined && params.context_id !== undefined && params.context_id !== contextId) return structured({ errorCode: "invalid_input" }, true);
          if (params.task_id !== undefined || required.includes("task_id")) assertTaskIdentifier(params.task_id, "taskId", true);
          if (writer && params.context_id !== undefined) assertTaskIdentifier(params.context_id, "contextId", true);
          if (required.includes("message") && (typeof params.message !== "string" || !params.message.trim())) return structured({ errorCode: "invalid_input" }, true);
          const remaining = toolDeadline(normalizeTimeoutMs(params.timeout_ms, defaultTimeout ?? (streaming ? DEFAULT_STREAM_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)));
          if (signal?.aborted) return structured({ errorCode: "aborted" }, true);
          const fetchImpl = authenticatedFetch({ command: [...pinned.helper], cwd: pinned.helperCwd, env: pinned.helperEnv,
            origin: evidence.pinnedOrigin, remaining, verifyHelper: pinned.verifyHelper, fetchImpl: pinned.fetchImpl });
          return await run(params, { baseUrl: entry.url, pinnedOrigin: evidence.pinnedOrigin, agent, protocol: "1.0", restricted: true,
            timeoutMs: remaining(), signal, fetchImpl });
        } catch (err) {
          return restrictedFailure(err);
        }
      },
    });
  }

  if (writer) {
    register("a2a_send", "A2A Send", "Send a message through the pinned route. Returns a task receipt only. Coding turns require human /a2a dispatch in standard mode.",
      { message: { type: "string" }, context_id: contextIdProperty }, ["message"], async (params, conn) => {
        assertModelDispatchRoute(conn.baseUrl, conn.agent, entry, gateways);
        const task = await sendMessage({ ...conn, message: params.message, contextId: params.context_id });
        if (task.state === REPLY_WITHHELD) return structured({ errorCode: "reply_withheld" }, true);
        if (params.context_id !== undefined && task.contextId !== params.context_id) throw new A2AError("SendMessage returned a mismatching contextId");
        return structured(taskReceipt(task, true));
      });
    register("a2a_cancel", "A2A Cancel", "Cancel a task through the pinned route. Returns a task receipt only.",
      { task_id: attachTaskIdProperty }, ["task_id"], async (params, conn) => {
        const task = await cancelTask({ ...conn, taskId: params.task_id });
        if (task.taskId !== params.task_id) throw new A2AError("CancelTask returned a mismatching taskId");
        return structured(taskReceipt(task, true));
      });
    return;
  }

  const pinnedContextId = assertTaskIdentifier(contextId, "contextId", true);
  /** @param {Awaited<ReturnType<typeof getTask>>} task @param {string} requestedTaskId */
  function childExtract(task, requestedTaskId) {
    if (task.taskId !== requestedTaskId || task.contextId !== pinnedContextId) throw new A2AError("Task does not match pinned scope");
    return structured({ ...taskReceipt(task, true), ...boundedText(task.text) });
  }
  register("a2a_list_tasks", "A2A List Tasks", "List one page of summaries within the pinned context.",
    listTaskProperties, [], async (params, conn) => {
      const page = await listTasks({ ...conn, ...listFilters(params), contextId: pinnedContextId });
      return structured(listExtract(page, params.include_artifacts, true));
    });
  register("a2a_get_task", "A2A Get Task", "Read a bounded task extract within the pinned context.",
    { task_id: attachTaskIdProperty }, ["task_id"], async (params, conn) => childExtract(
      await getTask({ ...conn, taskId: params.task_id }), params.task_id,
    ));
  register("a2a_subscribe", "A2A Subscribe", "Attach in the foreground and return a bounded extract from the pinned context.",
    { task_id: attachTaskIdProperty, ...listTaskProperties }, ["task_id"], async (params, conn) => childExtract(
      await attachTask({ ...conn, ...listFilters(params), taskId: params.task_id, contextId: pinnedContextId }), params.task_id,
    ), true);
}

/**
 * Registers the A2A tools on a Pi ExtensionAPI.
 *
 * @param {{ registerTool: (tool: Record<string, unknown>) => void; registerCommand?: (name: string, cmd: Record<string, unknown>) => void; appendEntry?: (customType: string, data?: unknown) => void; registerEntryRenderer?: (customType: string, renderer: (...args: any[]) => unknown) => void }} pi
 * @param {PiA2aOptions} [options]  Overrides, mainly for tests.
 * @param {CreateTextComponent} [createText]  Provided by the Pi entrypoint.
 */
export default function registerPiA2aExtension(pi, options = {}, createText) {
  const env = options.env ?? process.env;
  const requestedMode = resolveSessionMode(options.sessionMode, env[ENV_SESSION_MODE]);
  /** @type {LoadedGatewayConfig | undefined} */
  let fileConfig;
  try {
    // A trusted config can restrict the session even when the registry is programmatic.
    fileConfig = loadGatewayConfig(env);
  } catch (err) {
    if (requestedMode !== "standard" || (err instanceof A2AError && err.reason === "session_mode")) throw err;
    // Keep standard-mode route/config errors lazy, as before.
  }
  const sessionMode = resolveSessionMode(requestedMode, fileConfig?.sessionMode);
  if (sessionMode !== "standard") {
    const loaded = options.gateways !== undefined ? loadGatewayConfig(env, options) : fileConfig;
    if (!loaded) throw new A2AError("Restricted mode requires a configured named gateway");
    const pinned = snapshotRestrictedGateway(sessionMode, loaded, env, options);
    registerRestrictedTools(pi, pinned, normalizeTimeoutMs(options.timeoutMs ?? readConfig(env).timeoutMs, undefined),
      [...Object.values(loaded.gateways), ...Object.values(fileConfig?.gateways ?? {})]);
    return;
  }

  /**
   * @param {string | string[] | undefined} command
   * @param {string | undefined} origin
   * @param {string | undefined} cwd
   * @param {{ signal?: AbortSignal; remaining?: () => number }} auth
   */
  async function configuredAuth(command, origin, cwd, { signal, remaining }) {
    if (command && origin && remaining) {
      return { headers: {}, fetchImpl: authenticatedFetch({ command, origin, cwd, env, remaining, fetchImpl: options.fetchImpl }) };
    }
    return { headers: command ? await resolveHeaders({ headersHelper: command, env, cwd, signal }) : {}, fetchImpl: options.fetchImpl };
  }

  /**
   * Resolves a named gateway connection with strict URL binding and isolated credentials.
   *
   * @param {string} name
   * @param {LoadedGatewayConfig} loaded
   * @param {string | undefined} requestedUrl
   * @param {string | undefined} requestedAgent
   * @param {{ signal?: AbortSignal; remaining?: () => number; checkDispatchRoute?: CheckDispatchRoute }} helperOptions
   */
  async function buildNamedConnection(name, loaded, requestedUrl, requestedAgent, helperOptions) {
    validateGatewayName(name, "gateway");
    const entry = Object.hasOwn(loaded.gateways, name) ? loaded.gateways[name] : undefined;
    if (!entry) {
      const available = Object.keys(loaded.gateways).sort();
      throw new A2AError(
        `Unknown A2A gateway "${name}". ${available.length > 0 ? `Configured gateways: ${available.join(", ")}.` : "No named gateways are configured."}`,
      );
    }
    if (requestedUrl) {
      let normalized;
      try {
        normalized = normalizeGatewayUrl(requestedUrl, "url parameter");
      } catch {
        throw new A2AError(
          `Refusing to override named gateway "${name}" URL; omit url or target another gateway.`,
        );
      }
      if (normalized.url !== entry.url) {
        throw new A2AError(
          `Refusing to override named gateway "${name}" URL; omit url or target another gateway.`,
        );
      }
    }
    if (entry.rootEndpoint === true && requestedAgent) {
      throw new A2AError(
        `Refusing to route named agent on rootEndpoint gateway "${name}"; omit agent or target a multi-agent gateway.`,
      );
    }
    const agent = requestedAgent || entry.agent;
    helperOptions.checkDispatchRoute?.(entry.url, agent, entry);
    const helper = typeof entry.headersHelper === "string" || entry.headersHelper === undefined ? entry.headersHelper : [...entry.headersHelper];
    const helperCwd = loaded.configPath ? dirname(loaded.configPath) : (env.HOME?.trim() || undefined);
    const auth = await configuredAuth(helper, entry.origin, helperCwd, helperOptions);
    return {
      gateway: name,
      baseUrl: entry.url,
      agent,
      protocol: entry.protocol,
      pinnedOrigin: entry.origin,
      ...auth,
    };
  }

  /**
   * Resolves a legacy single-gateway connection (`options.baseUrl` or `PI_A2A_URL`).
   *
   * @param {string} configuredUrl
   * @param {string | string[] | undefined} headersHelper
   * @param {string | undefined} defaultAgent
   * @param {"auto" | "0.3" | "1.0" | undefined} protocol
   * @param {string | undefined} requestedUrl
   * @param {string | undefined} requestedAgent
   * @param {{ signal?: AbortSignal; remaining?: () => number; checkDispatchRoute?: CheckDispatchRoute }} helperOptions
   */
  async function buildLegacyConnection(configuredUrl, headersHelper, defaultAgent, protocol, requestedUrl, requestedAgent, helperOptions) {
    const baseUrl = requestedUrl || configuredUrl;
    if (headersHelper && requestedUrl) {
      let configuredOrigin;
      let requestedOrigin;
      try {
        configuredOrigin = new URL(configuredUrl).origin;
        requestedOrigin = new URL(requestedUrl).origin;
      } catch {
        throw new A2AError("Invalid A2A gateway URL.");
      }
      if (requestedOrigin !== configuredOrigin) {
        throw new A2AError(
          `Refusing to send configured credentials to cross-origin URL ${requestedOrigin} (pinned origin: ${configuredOrigin}).`,
        );
      }
    }
    const agent = requestedAgent || defaultAgent;
    helperOptions.checkDispatchRoute?.(baseUrl, agent);
    const pinnedOrigin = headersHelper ? configuredUrl : undefined;
    const auth = await configuredAuth(headersHelper, pinnedOrigin && helperOptions.remaining ? new URL(pinnedOrigin).origin : undefined, undefined, helperOptions);
    return {
      gateway: undefined,
      baseUrl,
      agent,
      protocol,
      pinnedOrigin,
      ...auth,
    };
  }

  /**
   * Resolves per-call connection settings. Header values only come from configured helpers.
   *
   * Precedence:
   * 1. params.gateway
   * 2. options.gateway
   * 3. options.baseUrl
   * 4. env.PI_A2A_GATEWAY
   * 5. env.PI_A2A_URL
   * 6. configFile.defaultGateway
   * 7. params.url (only if no legacy headersHelper is configured)
   * 8. error
   *
   * @param {{ gateway?: string; url?: string; agent?: string }} params
   * @param {AbortSignal} [signal]
   * @param {() => number} [remaining]
   * @param {DispatchPolicy} [dispatchPolicy]
   */
  async function connection(params, signal, remaining, dispatchPolicy) {
    /** @type {LoadedGatewayConfig | undefined} */
    let loaded;
    const load = () => (loaded ??= loadGatewayConfig(env, options));
    /** @type {CheckDispatchRoute} */
    const checkDispatchRoute = (baseUrl, agent, entry) => {
      if (!dispatchPolicy) return;
      const gateways = Object.values(load().gateways);
      // Startup config errors are normally lazy, but dispatch must not ignore a broken policy file.
      if (options.gateways !== undefined) gateways.push(...Object.values(loadGatewayConfig(env).gateways));
      dispatchPolicy(baseUrl, agent, entry, gateways);
    };
    const helperOptions = { signal, remaining, checkDispatchRoute };
    const config = readConfig(env);
    const requestedGateway = params.gateway?.trim() || undefined;
    const requestedUrl = params.url?.trim() || undefined;
    const requestedAgent = params.agent?.trim() || undefined;
    const optionsGateway = options.gateway?.trim() || undefined;
    const optionsBaseUrl = options.baseUrl?.trim() || undefined;
    const legacyHelper = options.headersHelper ?? config.headersHelper;
    const legacyAgent = options.agent || config.agent;

    if (requestedGateway) {
      return buildNamedConnection(requestedGateway, load(), requestedUrl, requestedAgent, helperOptions);
    }

    if (optionsGateway) {
      return buildNamedConnection(optionsGateway, load(), requestedUrl, requestedAgent, helperOptions);
    }

    if (optionsBaseUrl) {
      const legacyProtocol = normalizeProtocol(options.protocol ?? config.protocol, ENV_PROTOCOL);
      return buildLegacyConnection(optionsBaseUrl, legacyHelper, legacyAgent, legacyProtocol, requestedUrl, requestedAgent, helperOptions);
    }

    if (config.gateway) {
      return buildNamedConnection(config.gateway, load(), requestedUrl, requestedAgent, helperOptions);
    }

    if (config.baseUrl) {
      const legacyProtocol = normalizeProtocol(options.protocol ?? config.protocol, ENV_PROTOCOL);
      return buildLegacyConnection(config.baseUrl, legacyHelper, legacyAgent, legacyProtocol, requestedUrl, requestedAgent, helperOptions);
    }

    const registry = load();
    if (registry.defaultGateway) {
      return buildNamedConnection(registry.defaultGateway, registry, requestedUrl, requestedAgent, helperOptions);
    }

    if (requestedUrl) {
      if (legacyHelper) {
        throw new A2AError(
          `Refusing to send ${ENV_HEADERS_HELPER} credentials to a tool-supplied url when ${ENV_URL} is not configured.`,
        );
      }
      const legacyProtocol = normalizeProtocol(options.protocol ?? config.protocol, ENV_PROTOCOL);
      const agent = requestedAgent || legacyAgent;
      checkDispatchRoute(requestedUrl, agent);
      return {
        gateway: undefined,
        baseUrl: requestedUrl,
        agent,
        protocol: legacyProtocol,
        headers: {},
        pinnedOrigin: undefined,
        fetchImpl: options.fetchImpl,
      };
    }

    const available = Object.keys(registry.gateways).sort();
    if (available.length > 0) {
      throw new A2AError(
        `No default A2A gateway configured. Pass gateway (configured: ${available.join(", ")}), set ${ENV_GATEWAY}, or set defaultGateway in your config.`,
      );
    }
    throw new A2AError(`No A2A URL configured. Set ${ENV_URL}, configure ${ENV_CONFIG}, or pass the url parameter.`);
  }

  /**
   * Builds the sanitized gateway inventory for `a2a_gateways` and `/a2a gateways`.
   */
  function listGatewaysSummary() {
    const config = readConfig(env);
    const loaded = loadGatewayConfig(env, options);
    const optionsGateway = options.gateway?.trim() || undefined;
    const optionsBaseUrl = options.baseUrl?.trim() || undefined;
    const legacyUrl = optionsBaseUrl || config.baseUrl;
    const legacyHelper = options.headersHelper ?? config.headersHelper;
    const legacyAgent = options.agent || config.agent;
    const legacyProtocol = legacyUrl
      ? normalizeProtocol(options.protocol ?? config.protocol, ENV_PROTOCOL)
      : undefined;

    /** @type {{ kind: "named"; name: string } | { kind: "legacy" } | { kind: "none" }} */
    let activeDefault = { kind: "none" };
    if (optionsGateway) {
      activeDefault = { kind: "named", name: optionsGateway };
    } else if (optionsBaseUrl) {
      activeDefault = { kind: "legacy" };
    } else if (config.gateway) {
      activeDefault = { kind: "named", name: config.gateway };
    } else if (config.baseUrl) {
      activeDefault = { kind: "legacy" };
    } else if (loaded.defaultGateway) {
      activeDefault = { kind: "named", name: loaded.defaultGateway };
    }

    const gateways = Object.keys(loaded.gateways)
      .sort()
      .map((name) => {
        const entry = loaded.gateways[name];
        return {
          name,
          url: entry.url,
          ...(entry.agent ? { agent: entry.agent } : {}),
          ...(entry.rootEndpoint ? { rootEndpoint: true } : {}),
          ...(entry.protocol ? { protocol: entry.protocol } : {}),
          ...(entry.description ? { description: entry.description } : {}),
          auth: /** @type {"configured" | "none"} */ (entry.headersHelper ? "configured" : "none"),
          isDefault: activeDefault.kind === "named" && activeDefault.name === name,
        };
      });

    const legacy = legacyUrl
      ? {
          url: sanitizeDisplayUrl(legacyUrl),
          ...(legacyAgent ? { agent: legacyAgent } : {}),
          ...(legacyProtocol ? { protocol: legacyProtocol } : {}),
          auth: /** @type {"configured" | "none"} */ (legacyHelper ? "configured" : "none"),
          isDefault: activeDefault.kind === "legacy",
        }
      : undefined;

    return { activeDefault, gateways, ...(legacy ? { legacy } : {}) };
  }

  /**
   * Resolves the effective request timeout: tool `timeout_ms` → programmatic `options.timeoutMs` → `PI_A2A_TIMEOUT_MS` → `undefined` (client default).
   *
   * @param {unknown} paramTimeoutMs
   * @returns {number | undefined}
   */
  function resolveTimeoutMs(paramTimeoutMs) {
    if (paramTimeoutMs !== undefined) {
      return normalizeTimeoutMs(/** @type {number | string} */ (paramTimeoutMs), undefined);
    }
    if (options.timeoutMs !== undefined) {
      return normalizeTimeoutMs(options.timeoutMs, undefined);
    }
    const envTimeout = readConfig(env).timeoutMs;
    if (envTimeout !== undefined) {
      return normalizeTimeoutMs(envTimeout, undefined);
    }
    return undefined;
  }

  const renderMessageResult = createText ? { renderResult: createMessageResultRenderer(createText) } : {};

  // A `/a2a` result is kept in the transcript as a custom entry, which the model never receives, when
  // the host can both store and render one. Otherwise it is shown as a notice.
  const appendEntry = typeof pi.appendEntry === "function" ? pi.appendEntry.bind(pi) : undefined;
  const keepsSlashResults = Boolean(createText && appendEntry && typeof pi.registerEntryRenderer === "function");
  if (createText && appendEntry && typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer(SLASH_ENTRY_TYPE, createSlashEntryRenderer(createText));
  }

  /**
   * @param {{ gateway?: string; url?: string; agent?: string; message: string; context_id?: string; stream?: boolean; timeout_ms?: number }} params
   * @param {string} heading
   * @param {AbortSignal | undefined} signal
   * @param {((update: MessageToolUpdate) => void) | undefined} onUpdate
   * @param {string} [taskId]
   */
  async function executeMessageTool(params, heading, signal, onUpdate, taskId) {
    const stream = Boolean(params.stream);
    const startedAt = performance.now();
    /** @type {string[]} */
    const progress = [];
    const publishProgress = () => onUpdate?.({
      content: [{ type: "text", text: progress.length ? progress.join("\n") : "Streaming A2A response…" }],
      details: { progress: [...progress] },
    });
    const output = await guard(async () => {
      const conn = await connection(params, signal, undefined, assertModelDispatchRoute);
      if (stream) publishProgress();
      const result = await sendMessage({
        ...conn,
        message: params.message,
        taskId,
        contextId: params.context_id,
        stream,
        timeoutMs: resolveTimeoutMs(params.timeout_ms),
        signal,
        onEvent: stream ? (event) => {
          const elapsed = ((performance.now() - startedAt) / 1000).toFixed(1);
          // Standard-mode progress may display an unknown wire state; keep the result state normalized.
          const reportedState = event.state === "unknown" && (event.kind === "task" || event.kind === "status-update")
            ? /** @type {{ status?: { state?: unknown } }} */ (event.raw)?.status?.state : undefined;
          const state = typeof reportedState === "string" ? reportedState : event.state;
          const entry = safeTerminalText([event.kind, state, event.text].filter(Boolean).join(" — "))
            .replace(/\s+/g, " ").trim();
          const line = `[+${elapsed}s] ${entry}`;
          progress.push(line.length > MAX_PROGRESS_LINE_LENGTH ? `${line.slice(0, MAX_PROGRESS_LINE_LENGTH - 1)}…` : line);
          if (progress.length > MAX_PROGRESS_ENTRIES) progress.shift();
          publishProgress();
        } : undefined,
      });
      const { raw, events, ...rest } = result;
      const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
      return { text: formatResult(result, heading, conn.gateway), details };
    });
    if (stream) {
      return { ...output, details: { ...output.details, progress } };
    }
    return output;
  }

  /**
   * @typedef {{ notify: (message: string, level?: string) => void; setStatus: (text: string | undefined) => void; startTicker: (tick: () => void) => void }} SlashUi
   */

  /**
   * Sends one `/a2a` turn with streaming by default and a single blocking resend when the
   * server refuses the streaming method itself. See `runSlashCommand` for the `--context`
   * confirmation rules enforced here.
   *
   * @param {Awaited<ReturnType<typeof connection>>} conn
   * @param {{ message: string; contextId?: string; wantsStream: boolean; metadata?: Record<string, unknown>; heading: string; timeoutMs?: number }} turn
   * @param {SlashUi} ui
   */
  async function sendSlashTurn(conn, turn, ui) {
    const target = slashTarget(conn.gateway, conn.agent);
    const startedAt = performance.now();
    let phase = `sending to ${target}`;
    const showProgress = () => ui.setStatus(`A2A: ${phase}… ${Math.floor((performance.now() - startedAt) / 1000)}s`);
    ui.notify(`A2A: sending to ${target}…`);
    showProgress();
    // Keep the elapsed time moving while the agent is silent; never hold the process open for it.
    ui.startTicker(showProgress);

    const { wantsStream } = turn;
    // One messageId for the turn, so a server can recognize the blocking resend as the same message.
    const messageId = newId();
    const mismatchAbort = new AbortController();
    let sawStreamEvent = false;
    let contextMismatch = false;
    let contextConfirmed = false;
    const send = (/** @type {boolean} */ stream) => sendMessage({
      ...conn,
      message: turn.message,
      messageId,
      contextId: turn.contextId,
      metadata: turn.metadata,
      stream,
      timeoutMs: turn.timeoutMs ?? resolveTimeoutMs(undefined),
      signal: mismatchAbort.signal,
      onEvent: stream ? (event) => {
        sawStreamEvent = true;
        // Judge only the contextId the server put on this event, not the caller's fallback.
        if (turn.contextId !== undefined && event.serverContextId !== undefined) {
          if (event.serverContextId !== turn.contextId) {
            // Stop reading a stream bound to another context instead of waiting for it to end.
            contextMismatch = true;
            mismatchAbort.abort();
            return;
          }
          contextConfirmed = true;
        }
        // Only the fixed task-state vocabulary reaches the footer, never remote text.
        phase = `${target} ${normalizeTaskState(event.state)}`;
        showProgress();
      } : undefined,
    });
    // Until the server confirms the requested context, a failure's text and taskId are unverified.
    const sendFailure = (/** @type {unknown} */ err) =>
      turn.contextId === undefined || contextConfirmed ? err : unconfirmedSendError(err);
    let sent;
    try {
      sent = await send(wantsStream);
    } catch (err) {
      if (contextMismatch) throw new A2AError(CONTEXT_MISMATCH_ERROR);
      // Resend only what the client verified as a refusal of the streaming method itself.
      if (!wantsStream || sawStreamEvent || !isStreamingRefusal(err)) throw sendFailure(err);
      phase = `sending to ${target} without streaming`;
      showProgress();
      try {
        sent = await send(false);
      } catch (fallbackErr) {
        throw sendFailure(fallbackErr);
      }
    }
    if (turn.contextId !== undefined) {
      // Stream events were judged one by one above. Any other result carries the server's own
      // contextId, except a withheld reply, which carries only the caller's.
      if (!sawStreamEvent && sent.state !== REPLY_WITHHELD && sent.contextId !== undefined) {
        if (sent.contextId !== turn.contextId) throw new A2AError(CONTEXT_MISMATCH_ERROR);
        contextConfirmed = true;
      }
      if (!contextConfirmed) {
        if (sent.state !== REPLY_WITHHELD) throw new A2AError(CONTEXT_UNCONFIRMED_ERROR);
        // A withheld reply cannot confirm its context: nothing it carries is verified as this
        // context's, so report only a fixed local notice, without its text, taskId, or message.
        sent = { ...sent, taskId: undefined, contextId: undefined, text: "", error: WITHHELD_UNCONFIRMED_NOTICE };
      }
    }
    return { text: formatResult(sent, turn.heading, conn.gateway), details: { ...(conn.gateway ? { gateway: conn.gateway } : {}), ...sent } };
  }

  /** Lines naming a resumable session handle and its deep link, from local route names and server-returned ids only. */
  function formatHandle(/** @type {{ gateway: string; agent?: string; contextId: string; taskId?: string }} */ handle) {
    const lines = ["handle:", `  gateway: ${handle.gateway}`, `  agent: ${handle.agent ?? "(root endpoint)"}`, `  contextId: ${handle.contextId}`];
    if (handle.taskId) lines.push(`  taskId: ${handle.taskId}`);
    lines.push(`link: ${buildSessionLink(handle)}`);
    lines.push(`attach: /a2a attach --gateway ${handle.gateway}${handle.agent ? ` --agent ${handle.agent}` : ""} --context ${handle.contextId}`);
    return lines;
  }

  /**
   * `/a2a handoff`: captures a bounded working-tree summary, optionally uploads a screened patch
   * (`POST <rpcBase>/patches`) and sends the handoff turn with `codingContext` metadata.
   *
   * @param {import("./handoff.mjs").HandoffArgs} parsed
   * @param {SlashUi} ui
   */
  async function runHandoff(parsed, ui) {
    ui.setStatus("A2A: capturing working tree…");
    // `options.repoDir` is passed through unresolved: when it is undefined, git inherits the OS
    // process directory itself instead of a `process.cwd()` round trip.
    const capture = await captureWorkingTree({ cwd: options.repoDir, includePatch: parsed.patch });
    /** @type {import("./handoff.mjs").PatchValidation | undefined} */
    let validation;
    if (parsed.patch) {
      if (!capture.patch?.trim()) throw new A2AError("--patch requested but there are no tracked changes against HEAD to upload");
      assertPatchSize(capture.patch, "Working-tree patch");
      validation = validatePatchPaths(capture.patch);
      if (!validation.ok) throw new A2AError(`Refusing to upload patch: path check failed\n${formatPatchPreview(validation)}`);
      ui.setStatus("A2A: scanning patch for secrets…");
      await scanPatchForSecrets(capture.patch, { command: options.gitleaksCommand });
    }
    const remaining = toolDeadline(resolveTimeoutMs(undefined) ?? DEFAULT_STREAM_TIMEOUT_MS);
    ui.setStatus(`A2A: connecting to ${slashTarget(parsed.gateway, parsed.agent)}…`);
    const conn = await connection({ gateway: parsed.gateway, agent: parsed.agent }, undefined, remaining);
    if (!conn.gateway) throw new A2AError("/a2a handoff requires a named gateway (-g <gateway>); legacy URL routes cannot be attached or pulled later");
    const target = slashTarget(conn.gateway, conn.agent);
    /** @type {Record<string, string>} */
    const codingContext = { ...(capture.repo ? { repo: capture.repo } : {}), baseCommit: capture.head, branch: capture.branch };
    const message = ["Coding session handoff from Pi."];
    if (parsed.summary) message.push(parsed.summary);
    if (capture.repo) message.push(`repo: ${capture.repo}`);
    message.push(`branch: ${capture.branch}`, `baseCommit: ${capture.head}`);
    message.push(`working tree: ${capture.shortStat || "no tracked changes"}${capture.untracked ? `; ${capture.untracked} untracked file(s) not included` : ""}`);
    if (validation && capture.patch) {
      ui.setStatus(`A2A: uploading patch to ${target}…`);
      const upload = await sendPatch({ ...conn, patch: capture.patch, baseCommit: capture.head, branch: capture.branch, repo: capture.repo, timeoutMs: remaining() });
      const receipt = validatePatchReceipt(upload.response, upload);
      codingContext.basePatchRef = receipt.patchRef;
      codingContext.basePatchSha256 = receipt.sha256;
      const additions = validation.files.reduce((sum, file) => sum + file.additions, 0);
      const deletions = validation.files.reduce((sum, file) => sum + file.deletions, 0);
      message.push(`patch: ${receipt.patchRef} (${receipt.bytes} bytes, sha256 ${receipt.sha256}); ${validation.files.length} file(s), +${additions} -${deletions}`);
    } else {
      message.push("patch: none (metadata-only handoff)");
    }
    const sent = await sendSlashTurn(conn, { message: message.join("\n"), contextId: parsed.contextId, wantsStream: true, metadata: { codingContext },
      heading: "A2A coding session handoff sent", timeoutMs: remaining() }, ui);
    const lines = [sent.text, "", `branch: ${capture.branch}`, `baseCommit: ${capture.head}`];
    if (codingContext.basePatchRef) lines.push(`patchRef: ${codingContext.basePatchRef}`);
    const contextId = typeof sent.details.contextId === "string" ? sent.details.contextId : undefined;
    if (contextId) lines.push(...formatHandle({ gateway: conn.gateway, agent: conn.agent, contextId, taskId: sent.details.taskId }));
    else lines.push("The server returned no contextId, so this session has no resumable handle.");
    return { text: lines.join("\n"), details: { ...sent.details, codingContext } };
  }

  /**
   * `/a2a attach`: validates a handle against the gateway config exactly as a read-only child
   * would at startup, then prints the handle and the child binding. No network, no remote text.
   *
   * @param {import("./handoff.mjs").AttachArgs} parsed
   */
  function runAttach(parsed) {
    const loaded = loadGatewayConfig(env, options);
    let pinned;
    try {
      // The child's startup check, run with a clean environment so only the gateway entry and handle count.
      pinned = snapshotRestrictedGateway("read-only-child", loaded, env.HOME === undefined ? {} : { HOME: env.HOME },
        { gateway: parsed.gateway, agent: parsed.agent, contextId: parsed.contextId, allowLoopbackInRestrictedModeForTest: options.allowLoopbackInRestrictedModeForTest });
    } catch (err) {
      throw new A2AError(`Cannot attach: ${err instanceof Error ? err.message : String(err)}`);
    }
    const handle = { gateway: parsed.gateway, agent: pinned.agent, contextId: parsed.contextId };
    const lines = ["A2A session handle (read-only attach)", ...formatHandle(handle), "",
      "Read this session only in a fresh read-only child pinned to the handle. Never pull its remote text inline into a write-capable session:",
      "  PI_A2A_SESSION_MODE=read-only-child", `  PI_A2A_GATEWAY=${handle.gateway}`, `  PI_A2A_CONTEXT_ID=${handle.contextId}`,
      pinned.agent ? `  PI_A2A_AGENT=${pinned.agent}` : "  (unset PI_A2A_AGENT: rootEndpoint gateway)",
      "  Unset PI_A2A_URL, PI_A2A_HEADERS_HELPER, and PI_A2A_PROTOCOL; strip shell, edit, and write tools; inject read-only credentials.",
      "Accept back only validated metadata ({ taskId, contextId, state, truncated }, { tasks, hasMore }, or { errorCode, rpcCode? }); text and nextPageToken stay in the child."];
    return { text: lines.join("\n"), details: { ...handle, sessionMode: "read-only-child", link: buildSessionLink(handle) } };
  }

  /**
   * `/a2a pull`: fetches a task's `unified_patch` artifact, screens it, and previews it. With
   * `--apply --sha256 <digest>`, applies it only into a brand-new worktree on a new branch, and
   * only when the fetched patch still has the previewed digest and the task's `session_manifest`
   * names a `baseCommit`.
   *
   * @param {import("./handoff.mjs").PullArgs} parsed
   * @param {SlashUi} ui
   */
  async function runPull(parsed, ui) {
    // Refuse a dirty tree before any credential or network use.
    if (parsed.apply) await assertCleanWorkingTree(options.repoDir);
    const remaining = toolDeadline(resolveTimeoutMs(undefined) ?? DEFAULT_TIMEOUT_MS);
    ui.setStatus(`A2A: connecting to ${slashTarget(parsed.gateway, parsed.agent)}…`);
    const conn = await connection({ gateway: parsed.gateway, agent: parsed.agent }, undefined, remaining);
    let taskId = parsed.taskId;
    if (taskId === undefined) {
      ui.setStatus("A2A: listing tasks in context…");
      let page;
      try {
        page = await listTasks({ ...conn, contextId: parsed.contextId, pageSize: 100, timeoutMs: remaining() });
      } catch (err) {
        throw pullRequestFailure("Failed to list tasks for /a2a pull", "ListTasks", err);
      }
      // A paginated listing cannot prove the context holds exactly one completed task.
      if (page.nextPageToken) throw new A2AError("This context lists more tasks than one page; pass --task <taskId>");
      const completed = page.tasks.filter((task) => task.state === "completed" && task.contextId === parsed.contextId && task.taskId !== undefined);
      if (completed.length !== 1) {
        const ids = completed.map((task) => assertTaskIdentifier(task.taskId, "taskId", true));
        throw new A2AError(completed.length === 0 ? "No completed task found in this context; pass --task <taskId>"
          : `Several completed tasks in this context; pass --task <taskId>: ${ids.join(", ")}`);
      }
      taskId = assertTaskIdentifier(completed[0].taskId, "taskId", true);
    }
    ui.setStatus("A2A: fetching task…");
    let task;
    try {
      task = await getTask({ ...conn, taskId, timeoutMs: remaining() });
    } catch (err) {
      throw pullRequestFailure("Failed to fetch task for /a2a pull", "GetTask", err);
    }
    if (task.taskId !== taskId) throw new A2AError("GetTask returned a mismatching taskId");
    if (task.contextId !== parsed.contextId) throw new A2AError("Task does not belong to the requested contextId");
    const { patch, manifest } = extractPatchArtifact(task.raw);
    assertPatchSize(patch, "Pulled patch");
    const digest = patchDigest(patch);
    if (parsed.sha256 !== undefined && parsed.sha256 !== digest.sha256) {
      throw new A2AError(`Refusing ${parsed.apply ? "--apply" : "pull"}: the fetched patch (sha256 ${digest.sha256}) is not the previewed patch (--sha256 ${parsed.sha256}); preview again`);
    }
    const validation = validatePatchPaths(patch);
    ui.setStatus("A2A: scanning patch for secrets…");
    /** @type {string | undefined} */
    let scanRefusal;
    try {
      await scanPatchForSecrets(patch, { command: options.gitleaksCommand });
    } catch (err) {
      scanRefusal = err instanceof Error ? err.message : String(err);
    }
    const handle = { gateway: /** @type {string} */ (conn.gateway), agent: conn.agent, contextId: parsed.contextId, taskId };
    const lines = [`A2A patch ${parsed.apply ? "pull" : "preview"}`, ...formatHandle(handle),
      `patch: ${digest.bytes} bytes, sha256 ${digest.sha256}`];
    if (manifest) {
      // `manifest.branch` survives extractPatchArtifact only when it matches its strict ref-like pattern.
      lines.push(`manifest: verified${manifest.baseCommit ? `, baseCommit ${manifest.baseCommit}` : ""}${manifest.branch ? `, branch ${manifest.branch}` : ""}`);
    } else {
      lines.push("manifest: none (patch integrity is not server-attested)");
    }
    lines.push(formatPatchPreview(validation), `  secret scan: ${scanRefusal ? `REFUSED (${scanRefusal})` : "clean"}`);
    const screened = validation.ok && scanRefusal === undefined;
    if (!parsed.apply) {
      const applyCommand = `/a2a pull --gateway ${handle.gateway}${handle.agent ? ` --agent ${handle.agent}` : ""} --context ${handle.contextId} --task ${taskId} --apply --sha256 ${digest.sha256}`;
      lines.push(!screened ? "This patch cannot be applied."
        : manifest?.baseCommit === undefined ? "This patch cannot be applied: --apply requires a session_manifest with a baseCommit."
          : `Preview only. To apply into a new clean worktree, run exactly:\n  ${applyCommand}`);
      return { text: lines.join("\n"), details: { ...handle, sha256: digest.sha256, bytes: digest.bytes, files: validation.files, violations: validation.violations, applied: false } };
    }
    if (!validation.ok) throw new A2AError(`Refusing --apply: path check failed\n${formatPatchPreview(validation)}`);
    if (scanRefusal) throw new A2AError(`Refusing --apply: ${scanRefusal}`);
    if (parsed.sha256 === undefined) throw new A2AError("Refusing --apply: --sha256 <sha256> from the preview is required");
    if (manifest?.baseCommit === undefined) throw new A2AError("Refusing --apply: the task has no session_manifest with a baseCommit, so the patch base is unknown (preview is still available)");
    ui.setStatus("A2A: applying patch into a new worktree…");
    const worktree = await createPullWorktree({ cwd: options.repoDir, patch, contextId: parsed.contextId, taskId, baseCommit: manifest.baseCommit, worktreeParentDir: options.pullWorktreeDir });
    lines.push(`applied into new worktree: ${worktree.path}`, `branch: ${worktree.branch} (from ${worktree.baseCommit})`,
      "Your active checkout was not modified. Inspect the worktree before running anything from it.");
    return { text: lines.join("\n"), details: { ...handle, sha256: digest.sha256, bytes: digest.bytes, files: validation.files, applied: true, worktree } };
  }

  /**
   * Handles `/a2a` slash commands.
   *
   * Sends stream by default so the footer status can follow the task; the status is set before
   * any await and always cleared. The "sending" notice is emitted only after the route guard
   * and credentials resolve, so a refused dispatch produces exactly one error notice.
   *
   * With `--context`, a reply is shown only after the server itself returned that contextId:
   * a differing contextId is rejected, and one the server never returned is not assumed. A send
   * that fails before then is reported with a fixed local notice, not the failure's own text.
   *
   * @param {string | undefined} args
   * @param {{ mode?: string; ui?: { notify?: (message: string, level?: string) => void; setStatus?: (key: string, text: string | undefined) => void } }} [ctx]
   */
  async function runSlashCommand(args, ctx) {
    const notify = (/** @type {string} */ message, level = "info") => ctx?.ui?.notify?.(message, level);
    const setStatus = (/** @type {string | undefined} */ text) => ctx?.ui?.setStatus?.(SLASH_STATUS_KEY, text);
    const parsed = parseSlashArgs(args);
    if (parsed.kind === "error" || parsed.kind === "help") {
      notify(parsed.message, parsed.kind === "error" ? "error" : "info");
      return;
    }
    /** @type {ReturnType<typeof setInterval> | undefined} */
    let ticker;
    /** @type {SlashUi} */
    const ui = {
      notify,
      setStatus,
      startTicker(tick) {
        ticker = setInterval(tick, SLASH_STATUS_TICK_MS);
        ticker.unref?.();
      },
    };
    let result;
    try {
      result = await guard(async () => {
        if (parsed.kind === "gateways") {
          const summary = listGatewaysSummary();
          return { text: formatGateways(summary), details: summary };
        }
        if (parsed.kind === "attach") return runAttach(parsed);
        if (parsed.kind === "handoff") return runHandoff(parsed, ui);
        if (parsed.kind === "pull") return runPull(parsed, ui);
        setStatus(`A2A: ${parsed.kind === "card" ? "fetching card from" : "connecting to"} ${slashTarget(parsed.gateway, parsed.agent)}…`);
        const conn = await connection({ gateway: parsed.gateway, agent: parsed.agent }, undefined, undefined,
          parsed.kind === "send" && parsed.contextId === undefined ? requireCodingContext : undefined);
        if (parsed.kind === "card") {
          const summary = await getAgentCard({ ...conn });
          return { text: formatCard(summary, conn.gateway), details: { ...(conn.gateway ? { gateway: conn.gateway } : {}), ...summary } };
        }
        return sendSlashTurn(conn, { message: parsed.message, contextId: parsed.contextId, wantsStream: parsed.stream !== false, heading: "A2A message sent" }, ui);
      });
    } finally {
      clearInterval(ticker);
      setStatus(undefined);
    }
    const text = result.content[0].text;
    // Only the interactive TUI draws entries; other modes keep the notice.
    if (keepsSlashResults && appendEntry && (ctx?.mode === undefined || ctx.mode === "tui")) {
      try {
        // Terminal sequences are removed before storing, not only when drawing, so the session file
        // holds no text the operator cannot see in the transcript.
        appendEntry(SLASH_ENTRY_TYPE, { text: boundSlashEntryText(safeTerminalText(text)), isError: Boolean(result.isError) });
        return;
      } catch {
        // Fall through: the result is still shown once.
      }
    }
    notify(text, result.isError ? "error" : "info");
  }

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("a2a", {
      description: SLASH_USAGE,
      handler: runSlashCommand,
    });
  }

  pi.registerTool({
    name: "a2a_gateways",
    label: "A2A Gateways",
    description:
      "List configured named A2A gateways (names, URLs, default agents, protocols, descriptions, and whether auth is configured). Does not expose credentials or helper commands.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute() {
      return guard(async () => {
        const summary = listGatewaysSummary();
        return { text: formatGateways(summary), details: summary };
      });
    },
  });

  pi.registerTool({
    name: "a2a_list_tasks", label: "A2A List Tasks", description: "List one page of task summaries, optionally scoped by context or state.",
    parameters: { type: "object", properties: { ...routeProperties, ...listTaskProperties, timeout_ms: timeoutMsProperty }, additionalProperties: false },
    async execute(/** @type {string} */ _toolCallId, /** @type {Record<string, any>} */ params = {}, /** @type {AbortSignal} */ signal) {
      return guard(async () => {
        const remaining = toolDeadline(resolveTimeoutMs(params.timeout_ms) ?? DEFAULT_TIMEOUT_MS);
        const conn = await connection(params, signal, remaining);
        const page = await listTasks({ ...conn, ...listFilters(params), timeoutMs: remaining(), signal });
        const details = listExtract(page, params.include_artifacts);
        return { text: JSON.stringify(details), details };
      });
    },
  });

  pi.registerTool({
    name: "a2a_subscribe", label: "A2A Subscribe", description: "List and check an explicit task in a context, then subscribe in the foreground if live.",
    parameters: { type: "object", properties: { ...routeProperties, ...listTaskProperties, task_id: attachTaskIdProperty, timeout_ms: timeoutMsProperty },
      required: ["task_id", "context_id"], additionalProperties: false },
    async execute(/** @type {string} */ _toolCallId, /** @type {Record<string, any>} */ params, /** @type {AbortSignal} */ signal,
      /** @type {(update: ReturnType<typeof structured>) => void} */ onUpdate) {
      return guard(async () => {
        const remaining = toolDeadline(resolveTimeoutMs(params.timeout_ms) ?? DEFAULT_STREAM_TIMEOUT_MS);
        const conn = await connection(params, signal, remaining);
        const task = await attachTask({ ...conn, ...listFilters(params), taskId: params.task_id, contextId: params.context_id, timeoutMs: remaining(), signal,
          onEvent(event) {
            if (onUpdate) onUpdate(structured({ taskId: event.taskId, contextId: event.contextId, state: event.state, ...boundedText(event.text ?? "") }));
          },
        });
        const details = { ...taskReceipt(task), ...boundedText(task.text) };
        return { text: formatResult(details, "A2A task", conn.gateway), details };
      });
    },
  });

  pi.registerTool({
    name: "a2a_card",
    label: "A2A Card",
    description:
      "Fetch one A2A agent's Agent Card (/.well-known/agent.json or /.well-known/agent-card.json, under /a2a/{agent} when an agent is given).",
    parameters: {
      type: "object",
      properties: { gateway: gatewayProperty, agent: agentProperty, url: urlProperty },
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params ?? {}, signal);
        const summary = await getAgentCard({ ...conn, signal });
        const { card, ...rest } = summary;
        const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
        return { text: formatCard(summary, conn.gateway), details };
      });
    },
  });

  pi.registerTool({
    name: "a2a_get_task",
    label: "A2A Get Task",
    description: "Get the current state, text, and artifacts of an A2A task (tasks/get or GetTask).",
    parameters: {
      type: "object",
      properties: { task_id: taskIdProperty, gateway: gatewayProperty, agent: agentProperty, url: urlProperty },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params, signal);
        const result = await getTask(conn.baseUrl, { ...conn, taskId: params.task_id, signal });
        const { raw, ...rest } = result;
        const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
        return { text: formatResult(result, "A2A task", conn.gateway), details };
      });
    },
  });

  pi.registerTool({
    name: "a2a_cancel_task",
    label: "A2A Cancel Task",
    description: "Cancel a running A2A task (tasks/cancel or CancelTask).",
    parameters: {
      type: "object",
      properties: { task_id: taskIdProperty, gateway: gatewayProperty, agent: agentProperty, url: urlProperty },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params, signal);
        const result = await cancelTask(conn.baseUrl, { ...conn, taskId: params.task_id, signal });
        const { raw, ...rest } = result;
        const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
        return { text: formatResult(result, "A2A task cancel requested", conn.gateway), details };
      });
    },
  });

  pi.registerTool({
    name: "a2a_send_file",
    label: "A2A Send File",
    description:
      "Stage a file for an A2A task (POST /files/{task_id}/{name}). `name` must be a single file name without slashes. Content is UTF-8 text unless encoding is base64.",
    parameters: {
      type: "object",
      properties: {
        task_id: taskIdProperty,
        name: fileNameProperty,
        content: { type: "string", description: "File content (UTF-8 text, or base64 when encoding=base64)." },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Content encoding. Default utf8." },
        content_type: { type: "string", description: "Optional MIME type. Default application/octet-stream." },
        gateway: gatewayProperty,
        url: urlProperty,
      },
      required: ["task_id", "name", "content"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params, signal);
        if (params.encoding !== undefined && params.encoding !== "utf8" && params.encoding !== "base64") {
          throw new A2AError("encoding must be utf8 or base64");
        }
        let content;
        if (params.encoding === "base64") {
          const stripped = String(params.content).replace(/[\r\n\t ]+/g, "");
          if (stripped.length % 4 !== 0) {
            throw new A2AError("invalid base64 content");
          }
          const decoded = Buffer.from(stripped, "base64");
          if (decoded.toString("base64") !== stripped) {
            throw new A2AError("invalid base64 content");
          }
          content = decoded;
        } else {
          content = String(params.content);
        }
        const result = await sendFile(conn.baseUrl, {
          ...conn,
          taskId: params.task_id,
          name: params.name,
          content,
          contentType: params.content_type,
          signal,
        });
        const details = {
          ...(conn.gateway ? { gateway: conn.gateway } : {}),
          taskId: result.taskId,
          name: result.name,
          size: result.size,
          status: result.status,
        };
        return {
          text: `A2A file staged: ${result.name} (${result.size} bytes) for task ${result.taskId}${conn.gateway ? ` (gateway: ${conn.gateway})` : ""}`,
          details,
        };
      });
    },
  });

  pi.registerTool({
    name: "a2a_get_file",
    label: "A2A Get File",
    description: "Download a staged task file (GET /files/{task_id}/{name}). Text is returned inline; binary files are returned as base64.",
    parameters: {
      type: "object",
      properties: { task_id: taskIdProperty, name: fileNameProperty, gateway: gatewayProperty, url: urlProperty },
      required: ["task_id", "name"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params, signal);
        const file = await getFile(conn.baseUrl, { ...conn, taskId: params.task_id, name: params.name, signal });
        let isText = false;
        let body = "";
        if (!file.content.includes(0)) {
          try {
            body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.content);
            isText = true;
          } catch {
            isText = false;
          }
        }
        if (!isText) {
          body = file.content.toString("base64");
        }
        const encoding = isText ? "utf8" : "base64";
        const details = {
          ...(conn.gateway ? { gateway: conn.gateway } : {}),
          taskId: file.taskId,
          name: file.name,
          size: file.size,
          contentType: file.contentType,
          encoding,
        };
        return {
          text: `A2A file ${file.name} (${file.size} bytes, ${file.contentType}, ${encoding}${conn.gateway ? `, gateway: ${conn.gateway}` : ""})\n\n${body}`,
          details,
        };
      });
    },
  });

  pi.registerTool({
    name: "a2a_agents",
    label: "A2A Agents",
    description:
      "Discover A2A agents: fetches Agent Cards from /.well-known/agent.json or /.well-known/agent-card.json and the /a2a directory, or a single agent's card when `agent` is given.",
    parameters: {
      type: "object",
      properties: { gateway: gatewayProperty, url: urlProperty, agent: agentProperty },
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params ?? {}, signal);
        const discovery = await discoverAgents({ ...conn, signal });
        const rest = { baseUrl: discovery.baseUrl, agents: discovery.agents.map(({ card, ...item }) => item), errors: discovery.errors };
        const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
        return {
          text: formatAgents(discovery, conn.gateway),
          details,
        };
      });
    },
  });

  pi.registerTool({
    name: "a2a_send",
    label: "A2A Send",
    description:
      "Send a message to an A2A agent (JSON-RPC message/send or SendMessage, or streaming when stream=true). Returns the task id, state, and reply text. If state is input-required, continue with a2a_reply. " + CODING_DISPATCH_ERROR,
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "Text to send to the agent." },
        gateway: gatewayProperty,
        agent: agentProperty,
        url: urlProperty,
        context_id: contextIdProperty,
        stream: streamProperty,
        timeout_ms: timeoutMsProperty,
      },
      required: ["message"],
      additionalProperties: false,
    },
    ...renderMessageResult,
    async execute(_toolCallId, params, signal, onUpdate) {
      return executeMessageTool(params, "A2A message sent", signal, onUpdate);
    },
  });

  pi.registerTool({
    name: "a2a_status",
    label: "A2A Status",
    description: "Get the current state, text, and artifacts of an A2A task (tasks/get or GetTask).",
    parameters: {
      type: "object",
      properties: { task_id: taskIdProperty, gateway: gatewayProperty, agent: agentProperty, url: urlProperty },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params, signal);
        const result = await getTask({ ...conn, taskId: params.task_id, signal });
        const { raw, ...rest } = result;
        const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
        return { text: formatResult(result, "A2A task status", conn.gateway), details };
      });
    },
  });

  pi.registerTool({
    name: "a2a_reply",
    label: "A2A Reply",
    description:
      "Continue an A2A task that is in the input-required state by sending another user message with the same task id. " + CODING_DISPATCH_ERROR,
    parameters: {
      type: "object",
      properties: {
        task_id: taskIdProperty,
        message: { type: "string", description: "Reply text for the waiting agent." },
        gateway: gatewayProperty,
        agent: agentProperty,
        url: urlProperty,
        context_id: contextIdProperty,
        stream: streamProperty,
        timeout_ms: timeoutMsProperty,
      },
      required: ["task_id", "message"],
      additionalProperties: false,
    },
    ...renderMessageResult,
    async execute(_toolCallId, params, signal, onUpdate) {
      return executeMessageTool(params, "A2A reply sent", signal, onUpdate, params.task_id);
    },
  });

  pi.registerTool({
    name: "a2a_cancel",
    label: "A2A Cancel",
    description: "Cancel a running A2A task (tasks/cancel or CancelTask).",
    parameters: {
      type: "object",
      properties: { task_id: taskIdProperty, gateway: gatewayProperty, agent: agentProperty, url: urlProperty },
      required: ["task_id"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      return guard(async () => {
        const conn = await connection(params, signal);
        const result = await cancelTask({ ...conn, taskId: params.task_id, signal });
        const { raw, ...rest } = result;
        const details = conn.gateway ? { gateway: conn.gateway, ...rest } : rest;
        return { text: formatResult(result, "A2A task cancel requested", conn.gateway), details };
      });
    },
  });
}

export { registerPiA2aExtension };
