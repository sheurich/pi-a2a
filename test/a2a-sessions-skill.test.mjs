import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import registerPiA2aExtension from "../src/extension.mjs";

const SKILL_NAME = "a2a-sessions";
const packageRoot = new URL("../", import.meta.url);
const skill = readFileSync(new URL(`skills/${SKILL_NAME}/SKILL.md`, packageRoot), "utf8");
const manifest = JSON.parse(readFileSync(new URL("package.json", packageRoot), "utf8"));

/**
 * Reads single-line `key: value` frontmatter fields. The skill keeps every field a plain
 * one-line YAML scalar, so no YAML parser (and no dependency) is needed.
 *
 * @param {string} markdown
 * @returns {Record<string, string>}
 */
function frontmatter(markdown) {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(markdown)?.[1];
  assert.ok(block, "SKILL.md must start with a frontmatter block");
  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of block.split("\n")) {
    const match = /^([a-z][a-z-]*): (\S.*)$/.exec(line);
    assert.ok(match, `Unsupported frontmatter line: ${line}`);
    fields[match[1]] = match[2];
  }
  return fields;
}

/** @returns {Set<string>} Tool names registered by a standard-mode session. */
function registeredToolNames() {
  /** @type {Set<string>} */
  const names = new Set();
  registerPiA2aExtension({ registerTool: (tool) => names.add(String(tool.name)) }, { env: {} });
  return names;
}

/**
 * Runs `a2a_list_tasks` against a stub gateway and returns the exact receipt the tool emits, so the
 * skill's documented list-page schema is checked against `listExtract` in src/extension.mjs rather
 * than a hand-copied field list.
 *
 * @returns {Promise<{ tasks: Array<Record<string, unknown>>; nextPageToken?: string }>}
 */
async function listTasksReceipt() {
  /** @type {Map<string, { execute: (id: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<{ details: any; isError?: boolean }> }>} */
  const tools = new Map();
  const task = { id: "task-1", contextId: "ctx-1", status: { state: "TASK_STATE_COMPLETED" },
    artifacts: [{ artifactId: "artifact-1", parts: [{ text: "artifact text" }] }] };
  registerPiA2aExtension({ registerTool: (tool) => tools.set(String(tool.name), /** @type {any} */ (tool)) }, {
    env: {},
    gateways: { stub: { url: "https://gateway.example/a2a/", protocol: "1.0" } },
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "ListTasks");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tasks: [task], nextPageToken: "page-2" } }),
        { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const result = await tools.get("a2a_list_tasks")?.execute("call", { gateway: "stub", context_id: "ctx-1", include_artifacts: true }, new AbortController().signal);
  assert.ok(result && !result.isError, `a2a_list_tasks failed: ${JSON.stringify(result?.details)}`);
  return result.details;
}

/**
 * Reads the comma-separated field names of a `{ a, b, c }` shape written in inline code.
 *
 * @param {string} shape
 * @returns {string[]}
 */
function shapeFields(shape) {
  const inner = /^\{ (.*) \}$/.exec(shape)?.[1];
  assert.ok(inner !== undefined, `Not a braced shape: ${shape}`);
  return inner.split(", ");
}

describe(`${SKILL_NAME} skill`, () => {
  const fields = frontmatter(skill);

  it("declares a portable name matching its directory", () => {
    assert.equal(fields.name, SKILL_NAME);
    assert.match(fields.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(fields.name.length <= 64);
  });

  it("declares a plain one-line description of at most 1024 characters", () => {
    assert.ok(fields.description, "description is required for Pi to load the skill");
    assert.ok(fields.description.length <= 1024, `description is ${fields.description.length} characters`);
    // ": " and " #" would end or truncate a plain YAML scalar.
    assert.doesNotMatch(fields.description, /: | #/);
    assert.doesNotMatch(fields.description, /^[>|'"&*!%@`\[{]/);
  });

  it("is exported by the Pi manifest and published in the package files", () => {
    assert.ok(manifest.pi.skills.includes("./skills"));
    assert.ok(manifest.files.includes("skills/"));
  });

  it("names only a2a_* tools that the extension registers", () => {
    const registered = registeredToolNames();
    const mentioned = new Set(skill.match(/\ba2a_[a-z_]+\b/g));
    assert.ok(mentioned.size > 0, "SKILL.md must reference the a2a_* tools");
    for (const name of mentioned) {
      assert.ok(registered.has(name), `SKILL.md mentions unregistered tool ${name}`);
    }
  });

  it("documents the a2a_list_tasks page receipt with the exact fields the extension emits", async () => {
    const receipt = await listTasksReceipt();
    const pageFields = Object.keys(receipt);
    const entryFields = Object.keys(receipt.tasks[0]);
    assert.deepEqual(pageFields, ["tasks", "nextPageToken"]);
    assert.deepEqual(entryFields, ["taskId", "contextId", "state", "text", "truncated"]);

    // Section 3 describes the raw receipt as the page shape plus the per-entry shape.
    const joinSection = /## 3\. Join a session started elsewhere\n([\s\S]*?)\n## /.exec(skill)?.[1];
    assert.ok(joinSection, "SKILL.md must keep the join-session section");
    const documented = /`a2a_list_tasks`[^\n]*?returns one page as `([^`]+)`, where each `tasks` entry is `([^`]+)`/.exec(joinSection);
    assert.ok(documented, "Section 3 must document the a2a_list_tasks page and entry shapes");
    assert.deepEqual(shapeFields(documented[1]), pageFields);
    assert.deepEqual(shapeFields(documented[2]), entryFields);

    // The quarantine boundary passes the same page shape to the parent with only `text` withheld.
    const readingSection = /## Reading tasks\n([\s\S]*?)\n## /.exec(skill)?.[1];
    assert.ok(readingSection, "SKILL.md must keep the reading-tasks section");
    const accepted = /\| `([^`]+)` \| Every `tasks` entry is `([^`]+)`/.exec(readingSection);
    assert.ok(accepted, "Reading tasks must document the parent-accepted list page shape");
    assert.deepEqual(shapeFields(accepted[1]), pageFields);
    assert.deepEqual(shapeFields(accepted[2]), entryFields.filter((field) => field !== "text"));
    assert.doesNotMatch(readingSection, /\| `\{[^`]*\btext\b[^`]*\}` \|/, "the parent must never accept a child result that carries text");
  });
});
