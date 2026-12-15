/** A2A JSON-RPC and SSE client. */

export type ProtocolVersion = "auto" | "0.3" | "1.0";
export type TaskStatus = "submitted" | "working" | "input-required" | "auth-required" | "completed" | "failed" | "canceled" | "rejected";
export type WireTaskStatus = `TASK_STATE_${Uppercase<Exclude<TaskStatus, "input-required" | "auth-required">> | "INPUT_REQUIRED" | "AUTH_REQUIRED"}`;
export type TaskState = TaskStatus | "unknown" | "reply_withheld";

export interface ConnectionOptions {
  baseUrl: string | URL;
  agent?: string;
  protocol?: ProtocolVersion;
  pinnedOrigin?: string | URL;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TaskConnectionOptions extends ConnectionOptions {
  /** Use the 64-character identifier limit instead of the standard 256-character limit. */
  restricted?: boolean;
}

export interface StreamEvent {
  kind: "task" | "status-update" | "artifact-update" | "message";
  taskId?: string;
  /** Falls back to the caller's or an earlier event's contextId when this event omits one. */
  contextId?: string;
  /** Only the contextId the server put on this event; `undefined` when it omitted one. */
  serverContextId?: string;
  state?: TaskState;
  text?: string;
  final?: boolean;
  raw: unknown;
}

export interface NormalizedTaskResult {
  taskId: string | undefined;
  contextId: string | undefined;
  state: TaskState;
  text: string;
  raw: unknown;
  error?: string;
  events?: unknown[];
}

export interface TaskResult extends NormalizedTaskResult {
  taskId: string;
  contextId: string;
}

export interface MessageInput {
  message: string;
  /** Direct client API only. Defaults to one UUID per send, reused across wire attempts. */
  messageId?: string;
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
}

export interface SendMessageOptions extends TaskConnectionOptions, MessageInput {
  stream?: boolean;
  onEvent?: (event: StreamEvent) => void;
}

export interface ListFilters {
  contextId?: string;
  status?: TaskStatus | WireTaskStatus;
  pageSize?: number;
  pageToken?: string;
  includeArtifacts?: boolean;
}

export interface ListTasksOptions extends TaskConnectionOptions, ListFilters {}
export interface TaskPage {
  tasks: TaskResult[];
  nextPageToken: string | undefined;
}

export interface SubscribeToTaskOptions extends TaskConnectionOptions {
  taskId: string;
  contextId: string;
  onEvent?: (event: StreamEvent) => void;
}

export type AttachTaskOptions = SubscribeToTaskOptions & ListFilters;
export interface TaskOptions extends TaskConnectionOptions { taskId: string }
export interface GetTaskOptions extends TaskOptions { historyLength?: number }
export interface FileOptions extends Omit<ConnectionOptions, "agent" | "protocol"> { taskId: string; name: string }
export interface SendFileOptions extends FileOptions { content: string | Uint8Array; contentType?: string }
export interface SentFile { taskId: string; name: string; size: number; status: number; response: unknown; url: string }
export interface RetrievedFile { taskId: string; name: string; size: number; contentType: string; content: Buffer; text: string; url: string }
export interface DirectoryAgent { name: string; description?: string; url?: string }
export interface AgentCard {
  agent: string | undefined;
  name: string;
  description: string | undefined;
  url: string | undefined;
  version: string | undefined;
  protocolVersion?: string;
  streaming: boolean;
  skills: Array<{ id?: string; name?: string; description?: string }>;
  cardUrl: string;
  card: Record<string, unknown>;
}

export interface A2AErrorInfo { code?: number | string; status?: number; data?: unknown; reason?: string; taskId?: string; cause?: unknown }
export class A2AError extends Error {
  code?: number | string;
  status?: number;
  data?: unknown;
  reason?: string;
  taskId?: string;
  constructor(message: string, info?: A2AErrorInfo);
}

export const AGENT_CARD_PATH: "/.well-known/agent.json";
export const AGENT_CARD_V1_PATH: "/.well-known/agent-card.json";
export const AGENT_DIRECTORY_PATH: "/a2a";
export const MAX_AGENT_CARD_BYTES: number;
export const MAX_RPC_BODY_BYTES: number;
export const MAX_SSE_BYTES: number;
export const MAX_SSE_FRAMES: number;
export const MAX_FILE_BYTES: number;
export const FILES_PATH: "/files";
export const DEFAULT_TIMEOUT_MS: number;
export const DEFAULT_STREAM_TIMEOUT_MS: number;
export const MAX_TIMEOUT_MS: number;
export const PROTOCOL_VERSIONS: readonly ["auto", "0.3", "1.0"];
export const DEFAULT_PROTOCOL: "auto";
export const A2A_VERSION_HEADER: "a2a-version";
export const A2A_ERROR_CODES: Readonly<{
  TASK_NOT_FOUND: -32001;
  TASK_NOT_CANCELABLE: -32002;
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003;
  UNSUPPORTED_OPERATION: -32004;
  CONTENT_TYPE_NOT_SUPPORTED: -32005;
  INVALID_AGENT_RESPONSE: -32006;
  EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007;
  EXTENSION_SUPPORT_REQUIRED: -32008;
  VERSION_NOT_SUPPORTED: -32009;
}>;
export const REPLY_WITHHELD: "reply_withheld";
export const TERMINAL_STATES: ReadonlySet<TaskState>;
export const AGENT_NAME_PATTERN: RegExp;

export function normalizeTimeoutMs<T extends number | undefined>(value: number | string | null | undefined, fallback: T): number | T;
export function assertAllowedBaseUrl(baseUrl: string | URL): URL;
export function normalizeProtocol(value: unknown, label?: string): ProtocolVersion | undefined;
export function normalizeTaskState(state: unknown): TaskState;
export function assertTaskIdentifier(value: unknown, label: "taskId" | "contextId", restricted?: boolean): string;
export function buildAgentUrl(baseUrl: string | URL, agent?: string, path?: string): string;
export function buildRpcUrl(baseUrl: string | URL, agent?: string): string;
export function readBodyCapped(response: Response, maxBytes: number, signal?: AbortSignal): Promise<string>;
export function readBytesCapped(response: Response, maxBytes: number, signal?: AbortSignal): Promise<Buffer>;
export function newId(): string;
export function isReplyWithheld(input: { status?: number; error?: { data?: unknown } | null }): boolean;
/** True when a streaming send verified that the server refused the streaming method before processing the message. */
export function isStreamingRefusal(err: unknown): boolean;
export function rpcCall(options: Omit<ConnectionOptions, "protocol"> & { protocolVersion?: "0.3" | "1.0"; method: string; params: unknown }): Promise<unknown>;
export function parseSseStream(stream: ReadableStream<Uint8Array>, options?: { maxBytes?: number; signal?: AbortSignal }): AsyncGenerator<{ event: string; data: string; id?: string }>;
export function textFromParts(parts: unknown): string;
export function normalizeResult(result: unknown, restricted?: boolean): NormalizedTaskResult;
export function normalizeDirectory(directory: unknown): DirectoryAgent[];
export function discoverAgents(options: ConnectionOptions): Promise<{ baseUrl: string; agents: AgentCard[]; directory: DirectoryAgent[]; errors: string[] }>;
export function getAgentCard(options: ConnectionOptions): Promise<AgentCard>;
export function buildMessageParams(input: MessageInput & { protocol?: ProtocolVersion }): { message: Record<string, unknown> };
export function sendMessage(options: SendMessageOptions): Promise<NormalizedTaskResult>;
export function listTasks(options: ListTasksOptions): Promise<TaskPage>;
export function listTasks(baseUrl: string | URL, options?: Omit<ListTasksOptions, "baseUrl">): Promise<TaskPage>;
export function subscribeToTask(options: SubscribeToTaskOptions): Promise<TaskResult>;
export function subscribeToTask(baseUrl: string | URL, options: Omit<SubscribeToTaskOptions, "baseUrl">): Promise<TaskResult>;
export function attachTask(options: AttachTaskOptions): Promise<TaskResult>;
export function attachTask(baseUrl: string | URL, options: Omit<AttachTaskOptions, "baseUrl">): Promise<TaskResult>;
export function getTask(options: GetTaskOptions): Promise<NormalizedTaskResult>;
export function getTask(baseUrl: string | URL, options: Omit<GetTaskOptions, "baseUrl">): Promise<NormalizedTaskResult>;
export function cancelTask(options: TaskOptions): Promise<NormalizedTaskResult>;
export function cancelTask(baseUrl: string | URL, options: Omit<TaskOptions, "baseUrl">): Promise<NormalizedTaskResult>;
export function buildFileUrl(baseUrl: string | URL, taskId: string, name: string): string;
export function sendFile(options: SendFileOptions): Promise<SentFile>;
export function sendFile(baseUrl: string | URL, options: Omit<SendFileOptions, "baseUrl">): Promise<SentFile>;
export interface SendPatchOptions {
  baseUrl: string | URL;
  agent?: string;
  pinnedOrigin?: string | URL;
  /** Screened unified diff (UTF-8, at most MAX_PATCH_UPLOAD_BYTES). */
  patch: string;
  /** Full 40-hex commit the patch applies to. */
  baseCommit: string;
  branch: string;
  repo?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}
export interface SentPatch { status: number; response: unknown; sha256: string; bytes: number; url: string }
export const PATCHES_PATH: "/patches";
export const MAX_PATCH_UPLOAD_BYTES: number;
/** `POST <rpcBase>/patches` with `{ baseCommit, branch, repo?, sha256, bytes, patch }`; the caller verifies the receipt. */
export function sendPatch(options: SendPatchOptions): Promise<SentPatch>;
export function getFile(options: FileOptions): Promise<RetrievedFile>;
export function getFile(baseUrl: string | URL, options: Omit<FileOptions, "baseUrl">): Promise<RetrievedFile>;
