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
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
/** Grace period between SIGTERM and SIGKILL for a scanner that overran its deadline. */
const GITLEAKS_KILL_GRACE_MS = 2_000;
export const DEFAULT_GITLEAKS_COMMAND = Object.freeze([
  "gitleaks", "detect", "--pipe", "--no-banner", "--redact", "--log-level", "error", "--ignore-gitleaks-allow",
]);
/**
 * Environment variables that redirect git to another repository, index, object store, or
 * configuration. Every git invocation in this module drops them so the ambient environment cannot
 * change which checkout is captured, checked for cleanliness, or written into. `GIT_CONFIG` is
 * included because it redirects only `git config`, which would make the filter-driver enumeration
 * read a different file than the configuration `reset`, `status`, and `apply` honour.
 */
const GIT_ENV_BLOCKLIST = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM",
]);
/** `git -c` overrides applied to every git invocation in this module: no repository hook and no fsmonitor can run. */
const HOOK_FREE_GIT_CONFIG = Object.freeze(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
/** The `filter.<driver>.*` keys that name a command git would run; each is emptied for every configured driver during a pull. */
const FILTER_COMMAND_KEYS = Object.freeze(["smudge", "clean", "process"]);
const FILTER_COMMAND_KEY_REGEXP = "^filter\\..*\\.(smudge|clean|process)$";
/** Filter driver names that can be emptied with `-c filter.<name>.<key>=` unambiguously (no `=`, whitespace, or control characters). */
const FILTER_DRIVER_NAME_PATTERN = /^[!-<>-~]{1,128}$/;
/** The only file modes a patch may declare; symlinks, submodules, and any non-canonical spelling are refused. */
const ALLOWED_FILE_MODES = Object.freeze(["100644", "100755"]);
export const SESSION_LINK_SCHEME = "pi-a2a";
const PATCH_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
/** A displayable `session_manifest.branch`: a bounded ref-like name with no whitespace, control characters, or `..`. */
const MANIFEST_BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/;

export const HANDOFF_USAGE = "Usage: /a2a handoff [--gateway <gateway>] [--agent <agent>] [--context <contextId>] [--patch] [--summary <text>]";
export const ATTACH_USAGE = "Usage: /a2a attach --gateway <gateway> [--agent <agent>] --context <contextId>";
export const PULL_USAGE = "Usage: /a2a pull --gateway <gateway> [--agent <agent>] --context <contextId> [--task <taskId>] [--apply --sha256 <sha256>]";

/**
 * @typedef {{ kind: "handoff"; gateway?: string; agent?: string; contextId?: string; patch: boolean; summary?: string }} HandoffArgs
 * @typedef {{ kind: "attach"; gateway: string; agent?: string; contextId: string }} AttachArgs
 * @typedef {{ kind: "pull"; gateway: string; agent?: string; contextId: string; taskId?: string; apply: boolean; sha256?: string }} PullArgs
 * @typedef {{ kind: "error"; message: string }} ArgsError
 * @typedef {{ kind: "help"; message: string }} ArgsHelp
 */

/**
 * Parses the options of `/a2a handoff|attach|pull`. `--summary` takes the rest of the line.
 * `--apply` requires `--sha256`, the digest printed by the preview, so an apply is bound to the
 * exact patch bytes the operator reviewed.
 *
 * @param {"handoff" | "attach" | "pull"} subcommand
 * @param {string} rest  Text after the subcommand word.
 * @returns {HandoffArgs | AttachArgs | PullArgs | ArgsError | ArgsHelp}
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
  if (text === "--help" || text === "-h") return { kind: "help", message: usage };
  while (text) {
    const match = /^--(gateway|agent|context|task|sha256|summary|patch|apply)(?=\s|$)/.exec(text) ?? /^(-g)(?=\s|$)/.exec(text);
    if (!match) return error(`Unknown option "${text.split(/\s+/)[0]}".`);
    const flag = match[1] === "-g" ? "gateway" : match[1];
    text = text.slice(match[0].length).trim();
    const allowed = subcommand === "handoff" ? ["gateway", "agent", "context", "patch", "summary"]
      : subcommand === "attach" ? ["gateway", "agent", "context"] : ["gateway", "agent", "context", "task", "apply", "sha256"];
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

  const { gateway, agent, context, task, sha256: sha256Value } = values;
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
  let sha256;
  if (sha256Value !== undefined) {
    sha256 = sha256Value.toLowerCase();
    if (!SHA256_PATTERN.test(sha256)) return error("Invalid --sha256: expected the 64-hex patch digest printed by the preview.");
  }
  if (subcommand !== "handoff") {
    if (gateway === undefined) return error("--gateway <gateway> is required.");
    if (contextId === undefined) return error("--context <contextId> is required.");
  }
  if (subcommand === "pull" && flags.has("apply") && sha256 === undefined) {
    return error("--apply requires --sha256 <sha256>: preview first, then re-run the printed --apply command.");
  }
  if (subcommand === "handoff") {
    return { kind: "handoff", ...(gateway === undefined ? {} : { gateway }), ...(agent === undefined ? {} : { agent }),
      ...(contextId === undefined ? {} : { contextId }), patch: flags.has("patch"), ...(summary === undefined ? {} : { summary }) };
  }
  if (subcommand === "attach") {
    return { kind: "attach", gateway: /** @type {string} */ (gateway), ...(agent === undefined ? {} : { agent }), contextId: /** @type {string} */ (contextId) };
  }
  return { kind: "pull", gateway: /** @type {string} */ (gateway), ...(agent === undefined ? {} : { agent }), contextId: /** @type {string} */ (contextId),
    ...(taskId === undefined ? {} : { taskId }), apply: flags.has("apply"), ...(sha256 === undefined ? {} : { sha256 }) };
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
 * @typedef {object} PatchSection  One file's headers, reconciled before the file record is accepted.
 * @property {PatchFile} file
 * @property {boolean} git  Started by `diff --git` (otherwise a plain `---`/`+++` section).
 * @property {string} [headerOld]  Old path from `diff --git a/<old> b/<new>`.
 * @property {string} [headerNew]  New path from `diff --git a/<old> b/<new>`.
 * @property {string} [fromPath]  `rename from` / `copy from`.
 * @property {string} [toPath]  `rename to` / `copy to`.
 * @property {string | null} [oldPath]  `---` path, `null` for `/dev/null`, undefined until seen.
 * @property {string | null} [newPath]  `+++` path, `null` for `/dev/null`, undefined until seen.
 * @property {boolean} hasMode  A mode line (`old/new/new file/deleted file mode` or `index … <mode>`) was seen.
 */

/**
 * Validates the paths and structure of a unified diff without touching the filesystem.
 *
 * Accepts `git diff` output (with `a/` and `b/` prefixes) and plain `---`/`+++` diffs and rejects,
 * with a named rule, any NUL byte, absolute or `..` path, quoted or control-character path, file
 * mode other than exactly `100644` or `100755` (so symlink `120000`, submodule `160000`, and
 * non-canonical spellings such as `0120000` are all refused), binary patch, combined diff,
 * malformed hunk, mode-less rename or copy, header whose `diff --git`, `rename`/`copy`, and
 * `---`/`+++` paths disagree, or path matching `BLOCKED_PATCH_PATH_RULES`. Each `diff --git` or
 * plain `---` header starts a fresh file record. Returns the file list with `+`/`-` counts.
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
  const nul = diffText.indexOf("\u0000");
  if (nul !== -1) {
    return { ok: false, files, violations: [{ rule: "nul-byte", line: diffText.slice(0, nul).split("\n").length }] };
  }
  /** @type {PatchSection | undefined} */
  let section;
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
    if (ALLOWED_FILE_MODES.includes(mode)) return;
    const rule = /^0*120000$/.test(mode) ? "symlink" : /^0*160000$/.test(mode) ? "submodule" : "unsupported-file-mode";
    violations.push({ rule, path: section?.file.path, line });
  };
  const inconsistent = (/** @type {number} */ line, /** @type {string | undefined} */ path = section?.file.path) => {
    violations.push({ rule: "inconsistent-header", path, line });
  };
  /** Reconciles the open section's headers and finalizes its file record. */
  const closeSection = (/** @type {number} */ line) => {
    if (!section) return;
    const { file, git, headerOld, headerNew, fromPath, toPath, oldPath, newPath, hasMode } = section;
    section = undefined;
    if (!git) {
      if (oldPath === undefined || newPath === undefined || (oldPath === null && newPath === null)) inconsistent(line, file.path);
      else {
        file.path = newPath ?? /** @type {string} */ (oldPath);
        file.kind = oldPath === null ? "added" : newPath === null ? "deleted" : "modified";
      }
      return;
    }
    if (file.kind === "renamed" || file.kind === "copied") {
      if (fromPath === undefined || toPath === undefined || fromPath !== headerOld || toPath !== headerNew) inconsistent(line, file.path);
      // A rename or copy without a declared mode would inherit whatever mode (a symlink, say) the base has.
      if (!hasMode) violations.push({ rule: "missing-file-mode", path: file.path, line });
      return;
    }
    if (headerOld !== headerNew) inconsistent(line, file.path);
    if (file.kind === "added" && oldPath !== null && oldPath !== undefined) inconsistent(line, file.path);
    if (file.kind === "deleted" && newPath !== null && newPath !== undefined) inconsistent(line, file.path);
  };
  const openSection = (/** @type {Partial<PatchSection>} */ fields) => {
    reported.clear();
    const file = /** @type {PatchFile} */ ({ path: "", kind: "modified", additions: 0, deletions: 0 });
    files.push(file);
    section = { file, git: false, hasMode: false, ...fields };
    return section;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index];
    const line = index + 1;
    if (oldRemaining > 0 || newRemaining > 0) {
      if (text.startsWith("\\")) continue;
      if (text.startsWith("+")) { newRemaining -= 1; if (section) section.file.additions += 1; }
      else if (text.startsWith("-")) { oldRemaining -= 1; if (section) section.file.deletions += 1; }
      else if (text.startsWith(" ") || text === "") { oldRemaining -= 1; newRemaining -= 1; }
      else violations.push({ rule: "malformed-hunk", path: section?.file.path, line });
      if (oldRemaining < 0 || newRemaining < 0) violations.push({ rule: "malformed-hunk", path: section?.file.path, line });
      continue;
    }
    if (text.startsWith("diff --git ")) {
      closeSection(line);
      const header = text.slice("diff --git ".length);
      const opened = openSection({ git: true });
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
        if (split > 0 && header.indexOf(" b/", split + 1) !== -1) {
          violations.push({ rule: "ambiguous-header", path: header, line });
          continue;
        }
        oldPath = split > 0 ? stripPrefix(header.slice(0, split), "a") : undefined;
        newPath = split > 0 ? stripPrefix(header.slice(split + 1), "b") : undefined;
      }
      if (oldPath === undefined || newPath === undefined) {
        violations.push({ rule: "unexpected-path-prefix", path: header, line });
        continue;
      }
      opened.headerOld = oldPath;
      opened.headerNew = newPath;
      opened.file.path = newPath;
      if (oldPath !== newPath) opened.file.oldPath = oldPath;
      checkPath(newPath, line);
      if (oldPath !== newPath) checkPath(oldPath, line);
      continue;
    }
    if (text.startsWith("diff --cc ") || text.startsWith("diff --combined ")) {
      closeSection(line);
      violations.push({ rule: "combined-diff", line });
      continue;
    }
    // The no-newline marker may follow a hunk's final line.
    if (text.startsWith("\\ ")) continue;
    if (text === "GIT binary patch" || /^Binary files .* differ$/.test(text)) {
      violations.push({ rule: "binary-patch", path: section?.file.path, line });
      continue;
    }
    let match;
    if ((match = /^(old|new|deleted file|new file) mode (\S+)$/.exec(text))) {
      checkMode(match[2], line);
      if (!section?.git || section.oldPath !== undefined) inconsistent(line);
      else {
        section.hasMode = true;
        if (match[1] === "new file") section.file.kind = "added";
        if (match[1] === "deleted file") section.file.kind = "deleted";
      }
      continue;
    }
    if ((match = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (\S+))?$/.exec(text))) {
      if (match[1]) checkMode(match[1], line);
      if (!section?.git || section.oldPath !== undefined) inconsistent(line);
      else if (match[1]) section.hasMode = true;
      continue;
    }
    if ((match = /^(rename|copy) (from|to) (.*)$/.exec(text))) {
      const kind = match[1] === "rename" ? "renamed" : "copied";
      if (!section?.git || section.oldPath !== undefined || (section.file.kind !== "modified" && section.file.kind !== kind)
        || (match[2] === "from" ? section.fromPath : section.toPath) !== undefined) {
        inconsistent(line);
      } else {
        section.file.kind = kind;
        if (match[2] === "to") { section.toPath = match[3]; section.file.path = match[3]; } else { section.fromPath = match[3]; section.file.oldPath = match[3]; }
      }
      checkPath(match[3], line);
      continue;
    }
    if (/^(similarity|dissimilarity) index \d+%$/.test(text)) {
      if (!section?.git || section.oldPath !== undefined) inconsistent(line);
      continue;
    }
    if (text.startsWith("--- ") || text.startsWith("+++ ")) {
      const isOld = text.startsWith("---");
      const value = text.slice(4).replace(/\t.*$/, "");
      if (!isOld && (!section || section.oldPath === undefined || section.newPath !== undefined)) {
        inconsistent(line);
        continue;
      }
      if (isOld && (!section || section.oldPath !== undefined)) {
        // A second `---` (or one with no `diff --git`) starts a plain unified-diff section.
        closeSection(line);
        openSection({});
      }
      const open = /** @type {PatchSection} */ (section);
      if (value === "/dev/null") {
        if (isOld) open.oldPath = null; else open.newPath = null;
        if (open.git && (isOld ? open.file.kind !== "added" : open.file.kind !== "deleted")) inconsistent(line);
        continue;
      }
      const path = stripPrefix(value, isOld ? "a" : "b");
      if (path === undefined) {
        violations.push({ rule: "unexpected-path-prefix", path: value, line });
        if (isOld) open.oldPath = ""; else open.newPath = "";
        continue;
      }
      if (isOld) open.oldPath = path; else open.newPath = path;
      if (open.git) {
        const expected = isOld ? open.fromPath ?? open.headerOld : open.toPath ?? open.headerNew;
        if (expected !== undefined && path !== expected) inconsistent(line, path);
      } else if (!isOld || !open.file.path) {
        open.file.path = path;
      }
      checkPath(path, line);
      continue;
    }
    if ((match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text))) {
      if (!section) violations.push({ rule: "hunk-without-file", line });
      else if (section.oldPath === undefined || section.newPath === undefined) inconsistent(line);
      oldRemaining = match[1] === undefined ? 1 : Number(match[1]);
      newRemaining = match[2] === undefined ? 1 : Number(match[2]);
      continue;
    }
    // Content outside a hunk's declared line counts.
    if (/^[+\- ]/.test(text)) {
      violations.push({ rule: "malformed-hunk", path: section?.file.path, line });
      continue;
    }
    violations.push({ rule: "unrecognized-header", line });
  }
  if (oldRemaining > 0 || newRemaining > 0) violations.push({ rule: "malformed-hunk", path: section?.file.path, line: lines.length });
  closeSection(lines.length);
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
 * Screens a patch with `gitleaks detect --pipe`. Resolves only when gitleaks exits 0 after reading
 * the whole patch. Refuses when the binary is missing, exits non-zero for any reason, overruns the
 * deadline, reports a leak (exit 1), or cannot be fed the patch on stdin. The scan runs in a fresh
 * empty directory with a minimal environment (`PATH`, and `HOME`/`TMPDIR` pointing at that
 * directory), so no local `.gitleaksignore`, `.gitleaks.toml`, `GITLEAKS_CONFIG`, or other
 * ambient override can weaken it, and gitleaks output is never surfaced. A scanner that traps the
 * deadline's SIGTERM and exits 0 anyway is still refused. The scanner is trusted to consume its
 * whole stdin before exiting 0: this module verifies that the patch was fully delivered, not that
 * the scanner read it.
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
      const env = { ...(process.env.PATH === undefined ? {} : { PATH: process.env.PATH }), HOME: scanDir, TMPDIR: scanDir };
      const child = spawn(executable, args, { cwd: scanDir, stdio: ["pipe", "ignore", "ignore"], env });
      let timedOut = false;
      let stdinFinished = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let killTimer;
      const deadline = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), GITLEAKS_KILL_GRACE_MS);
      }, options.timeoutMs ?? GITLEAKS_TIMEOUT_MS);
      const settle = (/** @type {() => void} */ outcomeFn) => {
        clearTimeout(deadline);
        if (killTimer !== undefined) clearTimeout(killTimer);
        outcomeFn();
      };
      child.once("error", (err) => settle(() => reject(err)));
      child.once("close", (code, signal) => settle(() => {
        if (timedOut) reject(new A2AError("Secret scan failed closed: gitleaks exceeded its deadline"));
        else if (!stdinFinished) reject(new A2AError("Secret scan failed closed: gitleaks exited before reading the whole patch"));
        else resolvePromise({ code, signal });
      }));
      child.stdin.on("error", () => {
        settle(() => reject(new A2AError("Secret scan failed closed: the patch could not be delivered to gitleaks")));
        child.kill("SIGKILL");
      });
      child.stdin.once("finish", () => { stdinFinished = true; });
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

/** The caller's environment minus every variable that could redirect git elsewhere. */
function gitEnv() {
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
  for (const name of GIT_ENV_BLOCKLIST) delete env[name];
  return env;
}

/**
 * @typedef {{ input?: string; allowFailure?: boolean; config?: readonly string[] }} GitOptions
 */

/**
 * Runs git with `HOOK_FREE_GIT_CONFIG` always first, so no invocation in this module (including
 * `status`, `worktree list|remove`, `show-ref`, `rev-parse`, and `branch -D`) can run a repository
 * hook such as `reference-transaction` or a configured fsmonitor.
 *
 * @overload
 * @param {string | undefined} cwd  Omitted from the spawn options when undefined, so git inherits the OS process directory itself.
 * @param {string[]} args
 * @param {GitOptions & { rawStdout: true }} options  `rawStdout` returns stdout undecoded, for output that must not be lossily decoded.
 * @returns {Promise<{ code: number; stdout: Buffer; stderr: string }>}
 */
/**
 * @overload
 * @param {string | undefined} cwd
 * @param {string[]} args  Subcommand first; `options.config` (further `-c key=value` pairs) is inserted before it.
 * @param {GitOptions} [options]
 * @returns {Promise<{ code: number; stdout: string; stderr: string }>}
 */
/**
 * @param {string | undefined} cwd
 * @param {string[]} args
 * @param {GitOptions & { rawStdout?: boolean }} [options]
 * @returns {Promise<{ code: number; stdout: string | Buffer; stderr: string }>}
 */
function git(cwd, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile("git", [...HOOK_FREE_GIT_CONFIG, ...(options.config ?? []), ...args], {
      ...(cwd === undefined ? {} : { cwd }), timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * MAX_PATCH_BYTES, encoding: options.rawStdout ? "buffer" : "utf8", env: gitEnv(),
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
      resolvePromise({ code, stdout: options.rawStdout ? Buffer.from(stdout) : String(stdout), stderr: String(stderr) });
    });
    if (options.input !== undefined) {
      child.stdin?.once("error", () => {});
      child.stdin?.end(options.input, "utf8");
    }
  });
}

/**
 * Decodes a path printed by git (`rev-parse --show-toplevel`) as strict UTF-8 and strips only the
 * record terminator git appends: `\n` on POSIX, `\r\n` on Windows. Trailing spaces and, on POSIX,
 * a trailing `\r` are legal path bytes and are kept. Decoding is fatal because `U+FFFD`
 * substitution would silently turn the path into a different (possibly sibling) directory.
 *
 * @param {Buffer} buf  Raw stdout bytes.
 * @returns {string}
 */
export function decodeGitPath(buf) {
  /** @type {string} */
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new A2AError("Repository path is not valid UTF-8");
  }
  return process.platform === "win32" ? text.replace(/\r?\n$/, "") : text.replace(/\n$/, "");
}

/**
 * Resolves the working-tree root with `git rev-parse --show-toplevel`. An undefined `cwd` lets git
 * inherit the OS process directory directly; the printed path is decoded fatally by `decodeGitPath`.
 *
 * @param {string | undefined} cwd
 */
async function repoRoot(cwd) {
  const { code, stdout } = await git(cwd, ["rev-parse", "--show-toplevel"], { allowFailure: true, rawStdout: true });
  if (code !== 0 || !String(stdout).trim()) throw new A2AError("Not inside a git working tree");
  return decodeGitPath(stdout);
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
 * never included in the patch). Read-only. The stat, status, and diff run with
 * `filterFreeGitConfig` and `--ignore-submodules=all`, so re-reading a file whose stat data
 * changed cannot invoke a `clean` or `process` driver of the superproject or of a submodule. Both
 * diffs also pass `--no-textconv --no-ext-diff`, so a `diff.<driver>.textconv` or `diff.external`
 * command configured for a changed path cannot run either.
 *
 * @param {{ cwd?: string; includePatch: boolean }} options  `cwd` undefined means the OS process directory (see `repoRoot`).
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
  const filters = await filterFreeGitConfig(root);
  const shortStat = (await git(root, ["diff", "--shortstat", "--no-textconv", "--no-ext-diff", "--ignore-submodules=all", "HEAD", "--"], { config: filters })).stdout.trim();
  const porcelain = (await git(root, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all", "--"], { config: filters })).stdout.split("\n").filter(Boolean);
  const untracked = porcelain.filter((entry) => entry.startsWith("??")).length;
  /** @type {WorkingTreeCapture} */
  const capture = { root, ...(repo ? { repo } : {}), branch, head, shortStat, status: porcelain.slice(0, MAX_STATUS_LINES), untracked };
  if (includePatch) {
    const diff = await git(root, ["diff", "--no-color", "--no-textconv", "--no-ext-diff", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/", "HEAD", "--"], { config: filters });
    capture.patch = diff.stdout;
  }
  return capture;
}

/**
 * Refuses unless `git status --porcelain` is empty (tracked changes or untracked files). The status
 * runs with `filterFreeGitConfig`, so re-reading a file whose stat data changed cannot invoke a
 * configured `clean` or `process` driver. A populated submodule is refused before the status runs:
 * its own configuration (not enumerated by `filterFreeGitConfig`) could name a `clean` driver that
 * a recursive status would execute, so the status also passes `--ignore-submodules=all`. That flag
 * also hides a staged gitlink update, so the index is compared against HEAD separately with
 * `git diff --cached`, which never reads a working tree.
 *
 * @param {string | undefined} cwd  Undefined means the OS process directory (see `repoRoot`).
 */
export async function assertCleanWorkingTree(cwd) {
  const root = await repoRoot(cwd);
  // `ls-files --stage -z` records are `<mode> <object> <stage>\t<path>\0`; mode 160000 is a gitlink.
  const staged = (await git(root, ["ls-files", "--stage", "-z", "--"])).stdout.split("\u0000").filter(Boolean);
  const populatedSubmodules = staged.filter((entry) => entry.startsWith("160000 ") && existsSync(join(root, entry.slice(entry.indexOf("\t") + 1), ".git")));
  if (populatedSubmodules.length) throw new A2AError("Refusing --apply: the current working tree contains an initialized submodule (deinit it first)");
  const filters = await filterFreeGitConfig(root);
  const { stdout } = await git(root, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all", "--"], { config: filters });
  if (stdout.trim()) throw new A2AError("Refusing --apply: the current working tree is dirty (commit, stash, or clean it first)");
  const stagedAgainstHead = await git(root, ["diff", "--cached", "--name-only", "-z", "--no-textconv", "--no-ext-diff", "--ignore-submodules=none", "HEAD", "--"], { config: filters });
  if (stagedAgainstHead.stdout.trim()) throw new A2AError("Refusing --apply: the current working tree is dirty (commit, stash, or clean it first)");
  return root;
}

/**
 * Reduces an identifier to a single valid git ref segment: only `[A-Za-z0-9._-]`, no leading or
 * trailing `.`/`-`, no `..`, no `.lock` suffix, at most 40 characters (`@{` cannot survive the
 * character filter).
 *
 * @param {string} value
 */
export function branchSlug(value) {
  let slug = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").slice(0, 40);
  for (;;) {
    const trimmed = slug.replace(/^[.-]+|[.-]+$/g, "").replace(/\.lock$/i, "");
    if (trimmed === slug) break;
    slug = trimmed;
  }
  return slug || "session";
}

/**
 * Builds the `-c` overrides that empty the `smudge`, `clean`, and `process` commands of `lfs` and
 * of every filter driver configured in any git config scope, so no `.gitattributes` filter can run
 * while the pull worktree is checked out or patched. Drivers are enumerated from `cwd`, because
 * `includeIf "onbranch:…"` and `includeIf "gitdir:…"` can make a driver visible only inside a
 * particular worktree. Refuses when the drivers cannot be enumerated, a driver's name cannot be
 * spelled on the command line, or a command is still configured once the overrides are in effect.
 *
 * @param {string} cwd  The worktree whose effective configuration is enumerated.
 * @returns {Promise<string[]>}
 */
async function filterFreeGitConfig(cwd) {
  /** @param {string} stdout `git config -z --get-regexp` output: `key\nvalue\0` per entry (`key\0` when the value is empty). */
  const entries = (stdout) => stdout.split("\u0000").filter(Boolean).map((entry) => {
    const newline = entry.indexOf("\n");
    return newline === -1 ? { key: entry, value: "" } : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
  });
  const configured = await git(cwd, ["config", "-z", "--get-regexp", FILTER_COMMAND_KEY_REGEXP], { allowFailure: true });
  // Exit 1 with no output means no key matched.
  if (configured.code !== 0 && !(configured.code === 1 && configured.stdout === "")) throw new A2AError("Refusing --apply: could not enumerate configured git filter drivers");
  const drivers = new Set(["lfs"]);
  for (const { key } of entries(configured.stdout)) {
    const name = /^filter\.(.+)\.(smudge|clean|process)$/.exec(key)?.[1];
    if (name === undefined || !FILTER_DRIVER_NAME_PATTERN.test(name)) throw new A2AError("Refusing --apply: a configured git filter driver cannot be disabled for the pull worktree");
    drivers.add(name);
  }
  const config = [...drivers].flatMap((name) => FILTER_COMMAND_KEYS.flatMap((key) => ["-c", `filter.${name}.${key}=`]));
  // `--get-regexp` lists every value of a key in precedence order, so the last one is the effective command.
  const effective = await git(cwd, ["config", "-z", "--get-regexp", FILTER_COMMAND_KEY_REGEXP], { allowFailure: true, config });
  const effectiveCommands = new Map(entries(effective.stdout).map(({ key, value }) => [key, value]));
  if (effective.code !== 0 || [...effectiveCommands.values()].some((value) => value !== "")) {
    throw new A2AError("Refusing --apply: a configured git filter driver cannot be disabled for the pull worktree");
  }
  return config;
}

/**
 * Whether `path` is registered as a linked worktree of the repository at `root`. Reads
 * `git worktree list --porcelain -z`, whose NUL-terminated records never split on a newline inside
 * a path, and compares against git's canonical (symlink-resolved) spelling of the path.
 *
 * @param {string} root
 * @param {string} path  Canonical absolute path, as returned by `createPullWorktree`.
 * @returns {Promise<boolean | undefined>} `undefined` when the listing could not be read.
 */
export async function worktreeRegistered(root, path) {
  const listed = await git(root, ["worktree", "list", "--porcelain", "-z"], { allowFailure: true });
  if (listed.code !== 0) return undefined;
  return listed.stdout.split("\u0000").includes(`worktree ${path}`);
}

/**
 * Applies a screened patch into a brand-new worktree on a new branch at the manifest's
 * `baseCommit`. The caller's checkout is never touched: `git worktree add --no-checkout -b <branch>
 * <dir> <base>` registers the tree without writing a file, `filterFreeGitConfig` is then evaluated
 * from inside that worktree (so drivers included via `onbranch:` or `gitdir:` are caught too),
 * `git reset --hard HEAD` populates it, `git apply --check` verifies, then `git apply` writes.
 * Every git call is hook-free and fsmonitor-free, and the populate, check, and apply steps run
 * with the worktree's own filter-free overrides so no `.gitattributes` filter executes. Any
 * failure removes the worktree, the branch, and the directory again, probing exactly that branch
 * ref and worktree path afterwards; a cleanup step that fails or cannot be verified is named in
 * the thrown error.
 *
 * @param {{ cwd?: string; patch: string; contextId: string; taskId: string; baseCommit: string; worktreeParentDir?: string }} options  `cwd` undefined means the OS process directory (see `repoRoot`).
 * @returns {Promise<{ path: string; branch: string; baseCommit: string }>}  `path` is canonical (symlinks resolved), as git lists it.
 */
export async function createPullWorktree({ cwd, patch, contextId, taskId, baseCommit, worktreeParentDir }) {
  const root = await repoRoot(cwd);
  if (typeof baseCommit !== "string" || !COMMIT_PATTERN.test(baseCommit)) throw new A2AError("Refusing --apply: baseCommit is not a full 40-hex commit id");
  const exists = await git(root, ["cat-file", "-e", `${baseCommit}^{commit}`], { allowFailure: true });
  if (exists.code !== 0) throw new A2AError("Refusing --apply: baseCommit is not present in the local repository");
  const resolvedBase = (await git(root, ["rev-parse", `${baseCommit}^{commit}`])).stdout.trim();
  const filterFree = await filterFreeGitConfig(root);
  const parent = worktreeParentDir === undefined ? tmpdir() : resolve(worktreeParentDir);
  if (!isAbsolute(parent)) throw new A2AError("worktree parent directory must be absolute");
  // Canonical so the cleanup probe compares against the path exactly as `git worktree list` spells it.
  const path = realpathSync(mkdtempSync(join(parent, "pi-a2a-pull-")));
  // The directory's random suffix keeps repeated pulls of one task on distinct branches.
  const branch = `a2a-pull/${branchSlug(contextId)}/${branchSlug(taskId)}-${basename(path).slice("pi-a2a-pull-".length)}`;
  /** Undoes every artifact of a failed pull; `git worktree add -b` can leave the branch behind even when it fails. */
  const cleanup = async (/** @type {unknown} */ cause) => {
    /** @type {string[]} */
    const incomplete = [];
    await git(root, ["worktree", "remove", "--force", path], { allowFailure: true });
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      incomplete.push(`directory ${path}`);
    }
    // Probe exactly this worktree path; an unreadable listing is reported, never assumed clean.
    const registered = await worktreeRegistered(root, path);
    if (registered === undefined) incomplete.push(`worktree ${path} (git worktree list failed)`);
    else if (registered) incomplete.push(`worktree ${path}`);
    // Probe exactly this ref: `show-ref --verify` exits 0 when it exists, 1 when it is absent, anything else is indeterminate.
    const ref = await git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { allowFailure: true });
    if (ref.code === 0) {
      const deleted = await git(root, ["branch", "-D", branch], { allowFailure: true });
      if (deleted.code !== 0) incomplete.push(`branch ${branch}`);
    } else if (ref.code !== 1) {
      incomplete.push(`branch ${branch} (git show-ref failed)`);
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new A2AError(incomplete.length ? `${message}; cleanup incomplete, remove by hand: ${incomplete.join(", ")}` : message);
  };
  try {
    await git(root, ["worktree", "add", "--no-checkout", "--no-track", "-b", branch, path, resolvedBase], { config: filterFree });
    // Enumerated inside the new worktree: its HEAD is the pull branch and its gitdir is a linked one, so
    // drivers that `includeIf "onbranch:…"` or `includeIf "gitdir:…"` reveal only there are emptied too.
    const worktreeFilterFree = await filterFreeGitConfig(path);
    await git(path, ["reset", "--hard", "--quiet", "--no-recurse-submodules", "HEAD"], { config: worktreeFilterFree });
    await git(path, ["apply", "--check", "--"], { input: patch, config: worktreeFilterFree });
    await git(path, ["apply", "--"], { input: patch, config: worktreeFilterFree });
  } catch (err) {
    await cleanup(err);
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
  const branch = typeof manifest.branch === "string" && MANIFEST_BRANCH_PATTERN.test(manifest.branch) && !manifest.branch.includes("..") ? manifest.branch : undefined;
  const filesChanged = Array.isArray(manifest.filesChanged) && manifest.filesChanged.every((file) => typeof file === "string") ? manifest.filesChanged : undefined;
  return { patch, manifest: { ...(baseCommit === undefined ? {} : { baseCommit }), ...(branch === undefined ? {} : { branch }), ...(filesChanged === undefined ? {} : { filesChanged }) } };
}
