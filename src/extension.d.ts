/**
 * Type declarations for @sheurich/pi-a2a.
 */

import type { NormalizedTaskResult, ProtocolVersion, TaskState } from "./client.js";
export type { NormalizedTaskResult, ProtocolVersion, TaskState } from "./client.js";

export type SessionMode = "standard" | "writer" | "read-only-child";
export type RestrictedErrorCode = "invalid_input" | "request_failed" | "rpc_error" | "transport_error" | "reply_withheld" | "timed_out" | "aborted" | "coding_requires_human_a2a";
export interface RestrictedErrorReceipt { errorCode: RestrictedErrorCode; rpcCode?: number }
export interface RestrictedTaskReceipt { taskId: string; contextId: string; state: TaskState }
export interface RestrictedTaskExtract extends RestrictedTaskReceipt { text: string; truncated: boolean }
export interface RestrictedTaskPage { tasks: RestrictedTaskExtract[]; nextPageToken?: string }

export interface A2aToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
}

interface TextComponent {
  render(width: number): readonly string[];
  invalidate(): void;
}

type CreateTextComponent = (text: string) => TextComponent;

export interface A2aRegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: A2aToolResult) => void,
    ctx?: unknown,
  ): Promise<A2aToolResult>;
  renderResult?(
    result: { content: A2aToolResult["content"]; details?: { progress?: string[] } | null },
    options: { expanded: boolean; isPartial: boolean },
    theme: { fg(color: "warning" | "muted" | "error" | "toolOutput", text: string): string },
    context?: { isError?: boolean },
  ): TextComponent;
}

/** Minimal structural view of Pi's ExtensionAPI used by this extension. */
export interface PiLikeExtensionApi {
  registerTool(tool: A2aRegisteredTool): void;
  registerCommand?(
    name: string,
    command: {
      description?: string;
      handler(
        args: string | undefined,
        ctx?: { mode?: string; ui?: { notify?(message: string, level?: string): void; setStatus?(key: string, text: string | undefined): void } },
      ): Promise<void>;
    },
  ): void;
  appendEntry?(customType: string, data?: unknown): void;
  registerEntryRenderer?(customType: string, renderer: (...args: any[]) => unknown): void;
}

export interface GatewayInput {
  url: string;
  headersHelper?: string | string[];
  agent?: string;
  rootEndpoint?: boolean;
  coding?: boolean;
  humanOnly?: boolean;
  description?: string;
  protocol?: ProtocolVersion;
}

export interface ResolvedGateway {
  readonly name: string;
  readonly url: string;
  readonly origin: string;
  readonly headersHelper: string | readonly string[] | undefined;
  readonly agent: string | undefined;
  readonly rootEndpoint?: boolean;
  readonly coding?: boolean;
  readonly humanOnly?: boolean;
  readonly description: string | undefined;
  readonly protocol: ProtocolVersion | undefined;
}

export interface LoadedGatewayConfig {
  readonly source: "options" | "env" | "default-file" | "none";
  readonly configPath: string | undefined;
  readonly configSha256?: string;
  readonly resolvedConfigPath?: string;
  readonly sessionMode?: SessionMode;
  readonly defaultGateway: string | undefined;
  readonly gateways: Readonly<Record<string, ResolvedGateway>>;
}

export interface GatewayInventoryEntry {
  name: string;
  url: string;
  agent?: string;
  rootEndpoint?: boolean;
  protocol?: ProtocolVersion;
  description?: string;
  auth: "configured" | "none";
  isDefault: boolean;
}

export interface RestrictedGatewayEvidence {
  sessionMode: Exclude<SessionMode, "standard">;
  pinnedOrigin: string;
  configPath: string | null;
  configSha256: string | null;
  helperPath: string;
  helperSha256: string;
  rootEndpoint?: true;
  allowLoopbackInRestrictedModeForTest?: true;
}

export interface GatewayInventorySummary extends Partial<RestrictedGatewayEvidence> {
  activeDefault: { kind: "named"; name: string } | { kind: "legacy" } | { kind: "none" };
  gateways: GatewayInventoryEntry[];
  legacy?: {
    url: string;
    agent?: string;
    protocol?: ProtocolVersion;
    auth: "configured" | "none";
    isDefault: boolean;
  };
}

export interface PiA2aOptions {
  /** Restricted roles override standard but cannot conflict across startup sources. */
  sessionMode?: SessionMode;
  /** Read-only child context pin; overrides PI_A2A_CONTEXT_ID. */
  contextId?: string;
  /** Test-only exception for HTTP loopback gateways in restricted modes. */
  allowLoopbackInRestrictedModeForTest?: boolean;
  /** Overrides PI_A2A_URL. */
  baseUrl?: string;
  /** Overrides PI_A2A_HEADERS_HELPER. */
  headersHelper?: string | string[];
  /** Overrides PI_A2A_AGENT. */
  agent?: string;
  /** Explicitly opt in to pinning a root-endpoint gateway (no /a2a/{agent} suffix) in restricted modes. */
  rootEndpoint?: boolean;
  /** Overrides PI_A2A_PROTOCOL for legacy/ad-hoc calls. */
  protocol?: ProtocolVersion;
  /** Overrides PI_A2A_TIMEOUT_MS (request timeout in milliseconds, 1–3600000). */
  timeoutMs?: number;
  /** Default named gateway to target when `gateway` is omitted. */
  gateway?: string;
  /** Programmatic named gateway registry (replaces config file loading). */
  gateways?: Record<string, GatewayInput>;
  /** Repository directory for `/a2a handoff` and `/a2a pull` (defaults to process.cwd()). */
  repoDir?: string;
  /** Secret scanner argv for patch screening (defaults to `gitleaks detect --pipe --no-banner …`). */
  gitleaksCommand?: readonly string[];
  /** Parent directory for `/a2a pull --apply` worktrees (defaults to the OS temp directory). */
  pullWorktreeDir?: string;
  /** Environment to read configuration from (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Custom fetch implementation (tests). */
  fetchImpl?: typeof fetch;
}

export const ENV_URL: "PI_A2A_URL";
export const ENV_HEADERS_HELPER: "PI_A2A_HEADERS_HELPER";
export const ENV_AGENT: "PI_A2A_AGENT";
export const ENV_PROTOCOL: "PI_A2A_PROTOCOL";
export const ENV_TIMEOUT_MS: "PI_A2A_TIMEOUT_MS";
export const ENV_CONFIG: "PI_A2A_CONFIG";
export const ENV_GATEWAY: "PI_A2A_GATEWAY";
export const ENV_CONTEXT_ID: "PI_A2A_CONTEXT_ID";
export const ENV_SESSION_MODE: "PI_A2A_SESSION_MODE";
export const GATEWAY_NAME_PATTERN: RegExp;
export const MAX_CONFIG_BYTES: number;

export function readConfig(env?: NodeJS.ProcessEnv): {
  baseUrl: string | undefined;
  headersHelper: string | undefined;
  agent: string | undefined;
  protocol: string | undefined;
  timeoutMs: string | undefined;
  configPath: string | undefined;
  gateway: string | undefined;
};

export function loadGatewayConfig(
  env?: NodeJS.ProcessEnv,
  options?: { gateways?: Record<string, GatewayInput> },
): LoadedGatewayConfig;

export function validateGatewayConfig(
  rawConfig: unknown,
  sourceLabel?: string,
): Readonly<{ defaultGateway: string | undefined; sessionMode?: SessionMode; gateways: Readonly<Record<string, ResolvedGateway>> }>;

export function formatResult(result: NormalizedTaskResult, heading: string, gateway?: string): string;
export function formatGateways(summary: GatewayInventorySummary): string;
export function boundSlashEntryText(text: string): string;
export function parseSlashArgs(args: string | undefined):
  | { kind: "gateways" }
  | { kind: "card"; gateway?: string; agent?: string }
  | { kind: "send"; gateway?: string; agent?: string; contextId?: string; stream?: false; message: string }
  | { kind: "handoff"; gateway?: string; agent?: string; contextId?: string; patch: boolean; summary?: string }
  | { kind: "attach"; gateway: string; agent?: string; contextId: string }
  | { kind: "pull"; gateway: string; agent?: string; contextId: string; taskId?: string; apply: boolean; sha256?: string }
  | { kind: "help"; message: string }
  | { kind: "error"; message: string };

/**
 * Registers the tools allowed by the startup session mode. The standard mode also
 * registers `/a2a` when the host provides `registerCommand`.
 */
export default function registerPiA2aExtension(
  pi: PiLikeExtensionApi,
  options?: PiA2aOptions,
  createText?: CreateTextComponent,
): void;
export { registerPiA2aExtension };
