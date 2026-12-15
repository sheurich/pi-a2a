/**
 * Coding session handoff helpers for `/a2a handoff`, `/a2a attach`, and `/a2a pull`.
 *
 * Patches cross a trust boundary in both directions, so every patch is screened the same way
 * before it leaves or enters this machine: a pure path/structure check (`validatePatchPaths`)
 * and a fail-closed secret scan with `gitleaks detect --pipe` (`scanPatchForSecrets`). Git runs
 * through `execFile` without a shell, never mutates the caller's checkout, and applies pulled
 * patches only into a brand-new worktree on a new branch.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

import { A2AError, AGENT_NAME_PATTERN, assertTaskIdentifier } from "./client.mjs";
import { GATEWAY_NAME_PATTERN } from "./gateways.mjs";

/** Patches above this size are refused outright; they are never truncated. */
export const MAX_PATCH_BYTES = 256 * 1024;
/** Upper bound on status lines kept in a handoff summary. */
export const MAX_STATUS_LINES = 50;
/** Upper bound on files shown in a patch preview. */
export const MAX_PREVIEW_FILES = 100;
const MAX_DISPLAY_PATH_CHARS = 200;
const GIT_TIMEOUT_MS = 30_000;
const GITLEAKS_TIMEOUT_MS = 60_000;
export const DEFAULT_GITLEAKS_COMMAND = Object.freeze([
  "gitleaks", "detect", "--pipe", "--no-banner", "--redact", "--log-level", "error", "--ignore-gitleaks-allow",
]);
export const SESSION_LINK_SCHEME = "pi-a2a";
const PATCH_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

export const HANDOFF_USAGE = "Usage: /a2a handoff [--gateway <gateway>] [--agent <agent>] [--context <contextId>] [--patch] [--summary <text>]";
export const ATTACH_USAGE = "Usage: /a2a attach --gateway <gateway> [--agent <agent>] --context <contextId>";
export const PULL_USAGE = "Usage: /a2a pull --gateway <gateway> [--agent <agent>] --context <contextId> [--task <taskId>] [--apply]";

/**
 * @typedef {{ kind: "handoff"; gateway?: string; agent?: string; contextId?: string; patch: boolean; summary?: string }} HandoffArgs
 * @typedef {{ kind: "attach"; gateway: string; agent?: string; contextId: string }} AttachArgs
 * @typedef {{ kind: "pull"; gateway: string; agent?: string; contextId: string; taskId?: string; apply: boolean }} PullArgs
 * @typedef {{ kind: "error"; message: string }} ArgsError
 */

/**
 * Parses the options of `/a2a handoff|attach|pull`. `--summary` takes the rest of the line.
 *
 * @param {"handoff" | "attach" | "pull"} subcommand
 * @param {string} rest  Text after the subcommand word.
 * @returns {HandoffArgs | AttachArgs | PullArgs | ArgsError}
 */
export function parseHandoffArgs(subcommand, rest) {
  const usage = subcommand === "handoff" ? HANDOFF_USAGE : subcommand === "attach" ? ATTACH_USAGE : PULL_USAGE;
  const error = (/** @type {string} */ message) => /** @type {ArgsError} */ ({ kind: "error", message: `${message} ${usage}` });
  /** @type {Record<string, string>} */
  const values = {};
  /** @type {Set<string>} */
  const flags = new Set();
  let summary;
  let text = rest.trim();
  while (text) {
    const match = /^--(gateway|agent|context|task|summary|patch|apply)(?=\s|$)/.exec(text) ?? /^(-g)(?=\s|$)/.exec(text);
    if (!match) return error(`Unknown option "${text.split(/\s+/)[0]}".`);
    const flag = match[1] === "-g" ? "gateway" : match[1];
    text = text.slice(match[0].length).trim();
    const allowed = subcommand === "handoff" ? ["gateway", "agent", "context", "patch", "summary"]
      : subcommand === "attach" ? ["gateway", "agent", "context"] : ["gateway", "agent", "context", "task", "apply"];
    if (!allowed.includes(flag)) return error(`--${flag} is not valid for /a2a ${subcommand}.`);
    if (flag === "patch" || flag === "apply") {
      if (flags.has(flag)) return error(`Specify --${flag} once.`);
      flags.add(flag);
      continue;
    }
    if (flag === "summary") {
      if (!text) return error("--summary requires text.");
      summary = text;
      text = "";
      continue;
    }
    const value = /^(\S+)/.exec(text)?.[1];
    if (!value || value.startsWith("-") || Object.hasOwn(values, flag)) return error(`Specify one valid --${flag} <value>.`);
    text = text.slice(value.length).trim();
    values[flag] = value;
  }

  const { gateway, agent, context, task } = values;
  if (gateway !== undefined && !GATEWAY_NAME_PATTERN.test(gateway)) {
    return error(`Invalid gateway name: must be 1-63 lowercase letters, digits, or '-'.`);
  }
  if (agent !== undefined && !AGENT_NAME_PATTERN.test(agent)) return error("Invalid --agent <agent>.");
  let contextId;
  if (context !== undefined) {
    try {
      // Handles must also satisfy the read-only child's stricter identifier rule.
      contextId = assertTaskIdentifier(context, "contextId", subcommand !== "handoff");
    } catch {
      return error(subcommand === "handoff"
        ? "Invalid --context: expected a contextId of 1–256 letters, digits, or . _ : -"
        : "Invalid --context: expected a contextId of 1–64 letters, digits, or . _ : -");
    }
  }
  let taskId;
  if (task !== undefined) {
    try {
      taskId = assertTaskIdentifier(task, "taskId", true);
    } catch {
      return error("Invalid --task: expected a taskId of 1–64 letters, digits, or . _ : -");
    }
  }
  if (subcommand !== "handoff") {
    if (gateway === undefined) return error("--gateway <gateway> is required.");
    if (contextId === undefined) return error("--context <contextId> is required.");
  }
  if (subcommand === "handoff") {
    return { kind: "handoff", ...(gateway === undefined ? {} : { gateway }), ...(agent === undefined ? {} : { agent }),
      ...(contextId === undefined ? {} : { contextId }), patch: flags.has("patch"), ...(summary === undefined ? {} : { summary }) };
  }
  if (subcommand === "attach") {
    return { kind: "attach", gateway: /** @type {string} */ (gateway), ...(agent === undefined ? {} : { agent }), contextId: /** @type {string} */ (contextId) };
  }
  return { kind: "pull", gateway: /** @type {string} */ (gateway), ...(agent === undefined ? {} : { agent }), contextId: /** @type {string} */ (contextId),
    ...(taskId === undefined ? {} : { taskId }), apply: flags.has("apply") };
}

/**
 * Builds the resumable deep link for a session handle:
 * `pi-a2a://attach?gateway=<gateway>&agent=<agent>&context=<contextId>&task=<taskId>`.
 *
 * @param {{ gateway: string; agent?: string; contextId: string; taskId?: string }} handle
 */
export function buildSessionLink(handle) {
  const query = new URLSearchParams({ gateway: handle.gateway });
  if (handle.agent) query.set("agent", handle.agent);
  query.set("context", handle.contextId);
  if (handle.taskId) query.set("task", handle.taskId);
  return `${SESSION_LINK_SCHEME}://attach?${query.toString()}`;
}

// ---------------------------------------------------------------------------
// Patch path and structure validation (pure)
// ---------------------------------------------------------------------------

/**
 * Path rules a patch must not touch, checked against every path segment or the file basename.
 * Matching is case-insensitive so `Secrets/` and `.ENV` cannot slip past.
 *
 * @type {ReadonlyArray<{ rule: string; segment?: (segment: string) => boolean; base?: (base: string) => boolean }>}
 */
export const BLOCKED_PATCH_PATH_RULES = Object.freeze([
  { rule: "git-metadata", segment: (s) => s === ".git" || s === ".gitattributes" || s === ".gitmodules" },
  { rule: "github-config", segment: (s) => s === ".github" },
  { rule: "pi-config", segment: (s) => s === ".pi" },
  { rule: "ssh-config", segment: (s) => s === ".ssh" },
  { rule: "dotenv", segment: (s) => s.startsWith(".env") },
  { rule: "private-key", base: (b) => b.endsWith(".pem") || b.endsWith(".key") || b.startsWith("id_") },
  { rule: "secret-name", segment: (s) => s.includes("secret") || s.includes("token") },
  { rule: "build-entrypoint", base: (b) => b === "makefile" || b === "dockerfile" },
  { rule: "shell-script", base: (b) => b.endsWith(".sh") },
]);

/**
 * @typedef {{ path: string; oldPath?: string; kind: "modified" | "added" | "deleted" | "renamed" | "copied"; additions: number; deletions: number }} PatchFile
 * @typedef {{ rule: string; path?: string; line: number }} PatchViolation
 * @typedef {{ ok: boolean; files: PatchFile[]; violations: PatchViolation[] }} PatchValidation
 */

/** @param {string} path @returns {string | undefined} The rule a path breaks, if any. */
function pathViolation(path) {
  if (path === "") return "empty-path";
  if (/[\u0000-\u001f\u007f"]/.test(path) || /^\s|\s$/.test(path)) return "unsafe-path-characters";
  if (path.includes("\\")) return "backslash-path";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "absolute-path";
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return "path-traversal";
  const lower = segments.map((segment) => segment.toLowerCase());
  const base = lower[lower.length - 1];
  for (const { rule, segment, base: baseTest } of BLOCKED_PATCH_PATH_RULES) {
    if (segment && lower.some(segment)) return rule;
    if (baseTest && baseTest(base)) return rule;
  }
  return undefined;
}

/**
 * Strips the `a/` or `b/` prefix from a header path, returning undefined when the prefix is missing.
 *
 * @param {string} value
 * @param {"a" | "b"} prefix
 */
function stripPrefix(value, prefix) {
  return value.startsWith(`${prefix}/`) ? value.slice(2) : undefined;
}

/**
 * Validates the paths and structure of a unified diff without touching the filesystem.
 *
 * Accepts `git diff` output (with `a/` and `b/` prefixes) and rejects, with a named rule, any
 * absolute or `..` path, quoted or control-character path, symlink (`120000`) or submodule
 * (`160000`) mode, binary patch, combined diff, malformed hunk, or path matching
 * `BLOCKED_PATCH_PATH_RULES`. Returns the file list with `+`/`-` counts for previews.
 *
 * @param {unknown} diffText
 * @returns {PatchValidation}
 */
export function validatePatchPaths(diffText) {
  /** @type {PatchFile[]} */
  const files = [];
  /** @type {PatchViolation[]} */
  const violations = [];
  if (typeof diffText !== "string" || !diffText.trim()) {
    return { ok: false, files, violations: [{ rule: "empty-patch", line: 0 }] };
  }
  /** @type {PatchFile | undefined} */
  let current;
  let oldRemaining = 0;
  let newRemaining = 0;
  const lines = diffText.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  /** @type {Set<string>} */
  const reported = new Set();
  const checkPath = (/** @type {string} */ path, /** @type {number} */ line) => {
    const rule = pathViolation(path);
    // A file's header names its path up to three times; report each broken rule once per path.
    if (rule && !reported.has(`${rule}\u0000${path}`)) {
      reported.add(`${rule}\u0000${path}`);
      violations.push({ rule, path, line });
    }
    return rule === undefined;
  };
  const checkMode = (/** @type {string} */ mode, /** @type {number} */ line) => {
    if (mode === "120000") violations.push({ rule: "symlink", path: current?.path, line });
    else if (mode === "160000") violations.push({ rule: "submodule", path: current?.path, line });
  };

  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index];
    const line = index + 1;
    if (oldRemaining > 0 || newRemaining > 0) {
      if (text.startsWith("\\")) continue;
      if (text.startsWith("+")) { newRemaining -= 1; if (current) current.additions += 1; }
      else if (text.startsWith("-")) { oldRemaining -= 1; if (current) current.deletions += 1; }
      else if (text.startsWith(" ") || text === "") { oldRemaining -= 1; newRemaining -= 1; }
      else violations.push({ rule: "malformed-hunk", path: current?.path, line });
      if (oldRemaining < 0 || newRemaining < 0) violations.push({ rule: "malformed-hunk", path: current?.path, line });
      continue;
    }
    if (text.startsWith("diff --git ")) {
      const header = text.slice("diff --git ".length);
      reported.clear();
      current = { path: "", kind: "modified", additions: 0, deletions: 0 };
      files.push(current);
      if (header.startsWith('"') || header.includes(' "')) {
        violations.push({ rule: "unsafe-path-characters", path: header, line });
        continue;
      }
      const mid = (header.length - 1) / 2;
      let oldPath, newPath;
      if (Number.isInteger(mid) && header[mid] === " " && header.slice(0, mid).slice(2) === header.slice(mid + 1).slice(2)) {
        oldPath = stripPrefix(header.slice(0, mid), "a");
        newPath = stripPrefix(header.slice(mid + 1), "b");
      } else {
        const split = header.indexOf(" b/");
        oldPath = split > 0 ? stripPrefix(header.slice(0, split), "a") : undefined;
        newPath = split > 0 ? stripPrefix(header.slice(split + 1), "b") : undefined;
      }
      if (oldPath === undefined || newPath === undefined) {
        violations.push({ rule: "unexpected-path-prefix", path: header, line });
        continue;
      }
      current.path = newPath;
      if (oldPath !== newPath) current.oldPath = oldPath;
      checkPath(newPath, line);
      if (oldPath !== newPath) checkPath(oldPath, line);
      continue;
    }
    if (text.startsWith("diff --cc ") || text.startsWith("diff --combined ")) {
      violations.push({ rule: "combined-diff", line });
      continue;
    }
    // The no-newline marker may follow a hunk's final line.
    if (text.startsWith("\\ ")) continue;
    if (text === "GIT binary patch" || /^Binary files .* differ$/.test(text)) {
      violations.push({ rule: "binary-patch", path: current?.path, line });
      continue;
    }
    let match;
    if ((match = /^(old|new|deleted file|new file) mode (\d{6})$/.exec(text))) {
      checkMode(match[2], line);
      if (current && match[1] === "new file") current.kind = "added";
      if (current && match[1] === "deleted file") current.kind = "deleted";
      continue;
    }
    if ((match = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (\d{6}))?$/.exec(text))) {
      if (match[1]) checkMode(match[1], line);
      continue;
    }
    if ((match = /^(rename|copy) (from|to) (.*)$/.exec(text))) {
      if (current) {
        current.kind = match[1] === "rename" ? "renamed" : "copied";
        if (match[2] === "to") current.path = match[3];
        else current.oldPath = match[3];
      }
      checkPath(match[3], line);
      continue;
    }
    if (/^(similarity|dissimilarity) index \d+%$/.test(text)) continue;
    if (text.startsWith("--- ") || text.startsWith("+++ ")) {
      const value = text.slice(4).replace(/\t.*$/, "");
      if (value === "/dev/null") continue;
      const path = stripPrefix(value, text.startsWith("---") ? "a" : "b");
      if (path === undefined) {
        violations.push({ rule: "unexpected-path-prefix", path: value, line });
        continue;
      }
      if (!current) {
        // Plain unified diff without a `diff --git` header.
        current = { path, kind: "modified", additions: 0, deletions: 0 };
        files.push(current);
      } else if (text.startsWith("+++") && !current.path) {
        current.path = path;
      }
      checkPath(path, line);
      continue;
    }
    if ((match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text))) {
      if (!current) violations.push({ rule: "hunk-without-file", line });
      oldRemaining = match[1] === undefined ? 1 : Number(match[1]);
      newRemaining = match[2] === undefined ? 1 : Number(match[2]);
      continue;
    }
    // Content outside a hunk's declared line counts.
    if (/^[+\- ]/.test(text)) {
      violations.push({ rule: "malformed-hunk", path: current?.path, line });
      continue;
    }
    violations.push({ rule: "unrecognized-header", line });
  }
  if (oldRemaining > 0 || newRemaining > 0) violations.push({ rule: "malformed-hunk", path: current?.path, line: lines.length });
  if (files.length === 0 && violations.length === 0) violations.push({ rule: "no-files", line: 0 });
  for (const file of files) {
    if (!file.path) violations.push({ rule: "missing-path", line: 0 });
  }
  return { ok: violations.length === 0, files, violations };
}

/** Keeps remote-supplied paths displayable: strips controls and bounds the length. */
function displayPath(/** @type {string | undefined} */ path) {
  if (path === undefined) return "(unknown)";
  const cleaned = path.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
  return cleaned.length > MAX_DISPLAY_PATH_CHARS ? `${cleaned.slice(0, MAX_DISPLAY_PATH_CHARS - 1)}…` : cleaned;
}

/**
 * Formats a validated patch as a bounded file list with `+`/`-` counts, never patch content.
 *
 * @param {PatchValidation} validation
 */
export function formatPatchPreview(validation) {
  const lines = [];
  const shown = validation.files.slice(0, MAX_PREVIEW_FILES);
  for (const file of shown) {
    const rename = file.oldPath ? ` (from ${displayPath(file.oldPath)})` : "";
    lines.push(`  ${file.kind.padEnd(8)} +${file.additions} -${file.deletions}  ${displayPath(file.path)}${rename}`);
  }
  if (validation.files.length > shown.length) lines.push(`  … ${validation.files.length - shown.length} more files`);
  const additions = validation.files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = validation.files.reduce((sum, file) => sum + file.deletions, 0);
  lines.push(`  ${validation.files.length} file(s), +${additions} -${deletions}`);
  if (validation.violations.length) {
    lines.push("  path check: REFUSED");
    for (const violation of validation.violations.slice(0, 20)) {
      lines.push(`    ${violation.rule}${violation.path !== undefined ? `: ${displayPath(violation.path)}` : ""} (line ${violation.line})`);
    }
    if (validation.violations.length > 20) lines.push(`    … ${validation.violations.length - 20} more violations`);
  } else {
    lines.push("  path check: ok");
  }
  return lines.join("\n");
}

/** @param {string | Uint8Array} patch */
export function patchDigest(patch) {
  const bytes = typeof patch === "string" ? Buffer.from(patch, "utf8") : Buffer.from(patch);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
}

/** @param {string} patch @param {string} label */
export function assertPatchSize(patch, label = "Patch") {
  const { bytes } = patchDigest(patch);
  if (bytes > MAX_PATCH_BYTES) throw new A2AError(`${label} of ${bytes} bytes exceeds the ${MAX_PATCH_BYTES}-byte limit; it is never truncated`);
  return bytes;
}

// ---------------------------------------------------------------------------
// Secret scan (fail closed)
// ---------------------------------------------------------------------------

/**
 * Screens a patch with `gitleaks detect --pipe`. Resolves only when gitleaks exits 0. Refuses
 * when the binary is missing, exits non-zero for any reason, times out, or reports a leak
 * (exit 1). The scan runs in a fresh empty directory so no local `.gitleaksignore` or
 * `.gitleaks.toml` can weaken it, and gitleaks output is never surfaced.
 *
 * @param {string} patch
 * @param {{ command?: readonly string[]; timeoutMs?: number }} [options]
 */
export async function scanPatchForSecrets(patch, options = {}) {
  const [executable, ...args] = options.command ?? DEFAULT_GITLEAKS_COMMAND;
  if (!executable) throw new A2AError("Secret scan refused: no gitleaks command configured");
  const scanDir = mkdtempSync(join(tmpdir(), "pi-a2a-scan-"));
  try {
    /** @type {{ code: number | null; signal: NodeJS.Signals | null }} */
    const outcome = await new Promise((resolvePromise, reject) => {
      const child = spawn(executable, args, { cwd: scanDir, stdio: ["pipe", "ignore", "ignore"], timeout: options.timeoutMs ?? GITLEAKS_TIMEOUT_MS });
      child.once("error", reject);
      child.once("close", (code, signal) => resolvePromise({ code, signal }));
      child.stdin.once("error", () => {});
      child.stdin.end(patch, "utf8");
    });
    if (outcome.code === 1) throw new A2AError("Secret scan refused the patch: gitleaks detected a possible secret");
    if (outcome.code !== 0) {
      throw new A2AError(`Secret scan failed closed: gitleaks ${outcome.signal ? `was terminated (${outcome.signal})` : `exited with code ${outcome.code}`}`);
    }
  } catch (err) {
    if (err instanceof A2AError) throw err;
    const code = /** @type {{ code?: string }} */ (err)?.code;
    throw new A2AError(`Secret scan failed closed: ${code === "ENOENT" ? `gitleaks is not installed (${basename(executable)} not found)` : "gitleaks could not be run"}`);
  } finally {
    rmSync(scanDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Git (no shell, read-only except for the new pull worktree)
// ---------------------------------------------------------------------------

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: string; allowFailure?: boolean }} [options]
 * @returns {Promise<{ code: number; stdout: string; stderr: string }>}
 */
function git(cwd, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", args, {
      cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * MAX_PATCH_BYTES, encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    }, (error, stdout, stderr) => {
      const code = error ? (typeof (/** @type {{ code?: unknown }} */ (error)).code === "number" ? Number((/** @type {{ code?: unknown }} */ (error)).code) : -1) : 0;
      if (error && (/** @type {{ code?: unknown }} */ (error)).code === "ENOENT") {
        reject(new A2AError("git is not installed"));
        return;
      }
      if (code !== 0 && !options.allowFailure) {
        const detail = String(stderr).trim().split("\n").filter(Boolean).at(-1) ?? "";
        reject(new A2AError(`git ${args[0]} failed${detail ? `: ${detail.slice(0, 200)}` : ""}`));
        return;
      }
      resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (options.input !== undefined) {
      child.stdin?.once("error", () => {});
      child.stdin?.end(options.input, "utf8");
    }
  });
}

/** @param {string} cwd */
async function repoRoot(cwd) {
  const { code, stdout } = await git(cwd, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (code !== 0 || !stdout.trim()) throw new A2AError("Not inside a git working tree");
  return stdout.trim();
}

/** Drops userinfo, query, and fragment from a remote URL; non-URL remotes (scp syntax) are returned as-is. */
function sanitizeRemote(/** @type {string} */ remote) {
  const trimmed = remote.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return /^[^@\s]+@[^:\s]+:[^\s]+$/.test(trimmed) ? trimmed.replace(/^[^@]+@/, "") : undefined;
  }
}

/**
 * @typedef {{ root: string; repo?: string; branch: string; head: string; shortStat: string; status: string[]; untracked: number; patch?: string }} WorkingTreeCapture
 */

/**
 * Captures the handoff summary: branch, HEAD, short stat, bounded `git status --porcelain`, and
 * optionally the unified diff of tracked changes against HEAD (untracked files are listed but
 * never included in the patch). Read-only.
 *
 * @param {{ cwd: string; includePatch: boolean }} options
 * @returns {Promise<WorkingTreeCapture>}
 */
export async function captureWorkingTree({ cwd, includePatch }) {
  const root = await repoRoot(cwd);
  const head = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
  if (!COMMIT_PATTERN.test(head)) throw new A2AError("Could not resolve HEAD commit");
  const branchOut = (await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  const branch = branchOut === "HEAD" ? "(detached)" : branchOut;
  const remote = await git(root, ["remote", "get-url", "origin"], { allowFailure: true });
  const repo = remote.code === 0 ? sanitizeRemote(remote.stdout) : undefined;
  const shortStat = (await git(root, ["diff", "--shortstat", "HEAD", "--"])).stdout.trim();
  const porcelain = (await git(root, ["status", "--porcelain", "--untracked-files=all", "--"])).stdout.split("\n").filter(Boolean);
  const untracked = porcelain.filter((entry) => entry.startsWith("??")).length;
  /** @type {WorkingTreeCapture} */
  const capture = { root, ...(repo ? { repo } : {}), branch, head, shortStat, status: porcelain.slice(0, MAX_STATUS_LINES), untracked };
  if (includePatch) {
    const diff = await git(root, ["diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--"]);
    capture.patch = diff.stdout;
  }
  return capture;
}

/**
 * Refuses unless `git status --porcelain` is empty (tracked changes or untracked files).
 *
 * @param {string} cwd
 */
export async function assertCleanWorkingTree(cwd) {
  const root = await repoRoot(cwd);
  const { stdout } = await git(root, ["status", "--porcelain", "--untracked-files=all", "--"]);
  if (stdout.trim()) throw new A2AError("Refusing --apply: the current working tree is dirty (commit, stash, or clean it first)");
  return root;
}

/** @param {string} value */
function branchSlug(value) {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").replace(/\.lock$/i, "").slice(0, 40) || "session";
}

/**
 * Applies a screened patch into a brand-new worktree on a new branch. The caller's checkout is
 * never touched: `git worktree add -b <branch> <dir> <base>` creates the tree, `git apply --check`
 * verifies, then `git apply` writes. Any failure removes the worktree and branch again.
 *
 * @param {{ cwd: string; patch: string; contextId: string; taskId: string; baseCommit?: string; worktreeParentDir?: string }} options
 * @returns {Promise<{ path: string; branch: string; baseCommit: string }>}
 */
export async function createPullWorktree({ cwd, patch, contextId, taskId, baseCommit, worktreeParentDir }) {
  const root = await repoRoot(cwd);
  let base = "HEAD";
  if (baseCommit !== undefined) {
    if (!COMMIT_PATTERN.test(baseCommit)) throw new A2AError("Refusing --apply: baseCommit is not a full 40-hex commit id");
    const exists = await git(root, ["cat-file", "-e", `${baseCommit}^{commit}`], { allowFailure: true });
    if (exists.code !== 0) throw new A2AError("Refusing --apply: baseCommit is not present in the local repository");
    base = baseCommit;
  }
  const resolvedBase = (await git(root, ["rev-parse", `${base}^{commit}`])).stdout.trim();
  const parent = worktreeParentDir === undefined ? tmpdir() : resolve(worktreeParentDir);
  if (!isAbsolute(parent)) throw new A2AError("worktree parent directory must be absolute");
  const path = mkdtempSync(join(parent, "pi-a2a-pull-"));
  // The directory's random suffix keeps repeated pulls of one task on distinct branches.
  const branch = `a2a-pull/${branchSlug(contextId)}/${branchSlug(taskId)}-${basename(path).slice("pi-a2a-pull-".length)}`;
  try {
    await git(root, ["worktree", "add", "--no-track", "-b", branch, path, resolvedBase]);
  } catch (err) {
    rmSync(path, { recursive: true, force: true });
    throw err;
  }
  try {
    await git(path, ["apply", "--check", "--"], { input: patch });
    await git(path, ["apply", "--"], { input: patch });
  } catch (err) {
    await git(root, ["worktree", "remove", "--force", path], { allowFailure: true });
    await git(root, ["branch", "-D", branch], { allowFailure: true });
    rmSync(path, { recursive: true, force: true });
    throw err;
  }
  return { path, branch, baseCommit: resolvedBase };
}

// ---------------------------------------------------------------------------
// Patch receipts and manifests from remote tasks
// ---------------------------------------------------------------------------

/**
 * Validates a `POST …/patches` receipt against the uploaded bytes.
 *
 * @param {unknown} response
 * @param {{ sha256: string; bytes: number }} local
 * @returns {{ patchRef: string; sha256: string; bytes: number; expiresAt?: string }}
 */
export function validatePatchReceipt(response, local) {
  const receipt = /** @type {{ patchRef?: unknown; sha256?: unknown; bytes?: unknown; expiresAt?: unknown } | null} */ (response);
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw new A2AError("Patch upload returned a malformed receipt");
  if (typeof receipt.patchRef !== "string" || !PATCH_REF_PATTERN.test(receipt.patchRef)) throw new A2AError("Patch upload returned an invalid patchRef");
  if (typeof receipt.sha256 !== "string" || !SHA256_PATTERN.test(receipt.sha256) || receipt.sha256 !== local.sha256) {
    throw new A2AError("Patch upload receipt sha256 does not match the uploaded patch");
  }
  if (receipt.bytes !== local.bytes) throw new A2AError("Patch upload receipt byte count does not match the uploaded patch");
  const expiresAt = typeof receipt.expiresAt === "string" && receipt.expiresAt.length <= 64 ? receipt.expiresAt : undefined;
  return { patchRef: receipt.patchRef, sha256: receipt.sha256, bytes: local.bytes, ...(expiresAt === undefined ? {} : { expiresAt }) };
}

/** @param {unknown} raw @returns {Array<Record<string, any>>} */
export function taskArtifacts(raw) {
  const task = /** @type {{ status?: unknown; kind?: unknown; task?: { artifacts?: unknown }; artifacts?: unknown } | null} */ (raw);
  if (!task || typeof task !== "object") return [];
  const payload = task.status || task.kind ? task : task.task ?? task;
  const artifacts = /** @type {{ artifacts?: unknown }} */ (payload).artifacts;
  return Array.isArray(artifacts) ? artifacts.filter((artifact) => artifact && typeof artifact === "object") : [];
}

/** @param {Record<string, any>} artifact */
function artifactText(artifact) {
  if (!Array.isArray(artifact.parts)) return "";
  return artifact.parts.map((/** @type {{ text?: unknown; kind?: unknown; type?: unknown }} */ part) =>
    part && typeof part === "object" && typeof part.text === "string" && (part.kind === undefined || part.kind === "text" || part.type === "text") ? part.text : "").join("");
}

/**
 * Finds the task's `unified_patch` artifact text and, when present, verifies its
 * `session_manifest` (`complete`, `totalBytes`, `patchSha256`, optional `baseCommit`).
 *
 * @param {unknown} raw  Raw GetTask result.
 * @returns {{ patch: string; manifest?: { baseCommit?: string; branch?: string; filesChanged?: string[] } }}
 */
export function extractPatchArtifact(raw) {
  const artifacts = taskArtifacts(raw);
  const patchArtifact = artifacts.find((artifact) => artifact.name === "unified_patch");
  if (!patchArtifact) throw new A2AError("Task has no unified_patch artifact to pull");
  const patch = artifactText(patchArtifact);
  if (!patch) throw new A2AError("unified_patch artifact carries no text");
  const manifestArtifact = artifacts.find((artifact) => artifact.name === "session_manifest");
  if (!manifestArtifact) return { patch };
  let manifest;
  try {
    manifest = JSON.parse(artifactText(manifestArtifact));
  } catch {
    throw new A2AError("session_manifest artifact is not valid JSON");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new A2AError("session_manifest artifact is malformed");
  if (manifest.complete !== true || manifest.truncated === true) throw new A2AError("session_manifest reports an incomplete or truncated patch");
  const digest = patchDigest(patch);
  if (manifest.patchSha256 !== digest.sha256) throw new A2AError("session_manifest patchSha256 does not match the unified_patch artifact");
  if (manifest.totalBytes !== digest.bytes) throw new A2AError("session_manifest totalBytes does not match the unified_patch artifact");
  const baseCommit = typeof manifest.baseCommit === "string" && COMMIT_PATTERN.test(manifest.baseCommit) ? manifest.baseCommit : undefined;
  if (manifest.baseCommit !== undefined && baseCommit === undefined) throw new A2AError("session_manifest baseCommit is not a full commit id");
  const branch = typeof manifest.branch === "string" && manifest.branch.length <= 256 ? manifest.branch : undefined;
  const filesChanged = Array.isArray(manifest.filesChanged) && manifest.filesChanged.every((file) => typeof file === "string") ? manifest.filesChanged : undefined;
  return { patch, manifest: { ...(baseCommit === undefined ? {} : { baseCommit }), ...(branch === undefined ? {} : { branch }), ...(filesChanged === undefined ? {} : { filesChanged }) } };
}
