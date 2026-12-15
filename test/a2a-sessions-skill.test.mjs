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

/** @typedef {{ content: Array<{ text: string }>; details: any; isError?: boolean }} ToolResult */
/** @typedef {Map<string, { execute: (id: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<ToolResult> }>} ToolMap */

const STUB_URL = "https://gateway.example/a2a";

/**
 * Runs `a2a_list_tasks` against a stub gateway and returns the receipt as serialized into the tool
 * result, so the skill's documented list-page schema is checked against `listExtract` in
 * src/extension.mjs rather than a hand-copied field list. Serialization matters: a final page holds
 * `nextPageToken: undefined` in memory, and JSON drops that key.
 *
 * @param {"standard" | "read-only-child"} sessionMode
 * @param {string} [nextPageToken]  Cursor the gateway returns; omitted from the wire response when undefined.
 * @returns {Promise<{ tasks: Array<Record<string, unknown>>; nextPageToken?: string }>}
 */
async function listTasksReceipt(sessionMode, nextPageToken) {
  /** @type {ToolMap} */
  const tools = new Map();
  const child = sessionMode === "read-only-child";
  const task = { id: "task-1", contextId: "ctx-1", status: { state: "TASK_STATE_COMPLETED" },
    artifacts: [{ artifactId: "artifact-1", parts: [{ text: "artifact text" }] }] };
  registerPiA2aExtension({ registerTool: (tool) => tools.set(String(tool.name), /** @type {any} */ (tool)) }, {
    env: {},
    sessionMode,
    gateway: "stub",
    ...(child ? { contextId: "ctx-1" } : {}),
    gateways: { stub: { url: STUB_URL, protocol: "1.0", agent: "pinned-agent",
      headersHelper: [process.execPath, "-e", "console.log('Authorization: Bearer stub')"] } },
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "ListTasks");
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tasks: [task], nextPageToken } }),
        { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  // A restricted child refuses route parameters; its gateway and context are pinned at startup.
  const params = child ? { include_artifacts: true } : { gateway: "stub", context_id: "ctx-1", include_artifacts: true };
  const result = await tools.get("a2a_list_tasks")?.execute("call", params, new AbortController().signal);
  assert.ok(result && !result.isError, `a2a_list_tasks failed: ${JSON.stringify(result?.details)}`);
  return JSON.parse(result.content[0].text);
}

/**
 * Runs a standard-mode `a2a_send` that the client must refuse before any request leaves the machine.
 *
 * @param {Record<string, unknown>} gatewayEntry
 * @param {Record<string, unknown>} [route]
 * @returns {Promise<ToolResult>}
 */
async function refusedSend(gatewayEntry, route = {}) {
  /** @type {ToolMap} */
  const tools = new Map();
  registerPiA2aExtension({ registerTool: (tool) => tools.set(String(tool.name), /** @type {any} */ (tool)) }, {
    env: {},
    gateways: { stub: /** @type {any} */ ({ url: STUB_URL, protocol: "1.0", ...gatewayEntry }) },
    fetchImpl: async () => assert.fail("a pre-dispatch refusal must not issue a request"),
  });
  const result = await tools.get("a2a_send")?.execute("call", { gateway: "stub", message: "hello", ...route }, new AbortController().signal);
  assert.ok(result?.isError, "a2a_send must be refused");
  return result;
}

/**
 * Reads the comma-separated field names of a `{ a, b, c? }` shape written in inline code.
 *
 * @param {string} shape
 * @returns {string[]}
 */
function shapeFields(shape) {
  const inner = /^\{ (.*) \}$/.exec(shape)?.[1];
  assert.ok(inner !== undefined, `Not a braced shape: ${shape}`);
  return inner.split(", ");
}

/**
 * Returns the body of a `## <heading>` section of SKILL.md.
 *
 * @param {string} heading
 * @returns {string}
 */
function skillSection(heading) {
  const start = skill.indexOf(`\n## ${heading}\n`);
  assert.ok(start >= 0, `SKILL.md must keep the "${heading}" section`);
  const bodyStart = start + heading.length + 5;
  const end = skill.indexOf("\n## ", bodyStart - 1);
  return skill.slice(bodyStart, end < 0 ? undefined : end);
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

  it("documents the a2a_list_tasks page receipt with the exact fields the extension serializes", async () => {
    const entryFields = ["taskId", "contextId", "state", "text", "truncated"];

    // Section 3 describes the raw receipt as the page shape plus the per-entry shape.
    const documented = /`a2a_list_tasks`[^\n]*?returns one page as `([^`]+)`, where each `tasks` entry is `([^`]+)`/.exec(skillSection("3. Join a session started elsewhere"));
    assert.ok(documented, "Section 3 must document the a2a_list_tasks page and entry shapes");
    const documentedPage = shapeFields(documented[1]);
    assert.deepEqual(shapeFields(documented[2]), entryFields);

    for (const sessionMode of /** @type {const} */ (["standard", "read-only-child"])) {
      // A page with a cursor serializes every documented field; `?` marks the optional one.
      const morePages = await listTasksReceipt(sessionMode, "page-2");
      assert.deepEqual(Object.keys(morePages), documentedPage.map((field) => field.replace(/\?$/, "")), sessionMode);
      assert.deepEqual(Object.keys(morePages.tasks[0]), entryFields, sessionMode);
      assert.equal(morePages.nextPageToken, "page-2", sessionMode);

      // A final-page gateway response with no nextPageToken serializes only the required fields.
      const finalPage = await listTasksReceipt(sessionMode);
      assert.deepEqual(Object.keys(finalPage), documentedPage.filter((field) => !field.endsWith("?")), sessionMode);
      assert.deepEqual(Object.keys(finalPage), ["tasks"], sessionMode);
      assert.deepEqual(Object.keys(finalPage.tasks[0]), entryFields, sessionMode);
    }

    // The restricted-session table names the same child receipt shapes.
    const restricted = /\| `read-only-child` \|[^\n]*\| `([^`]+)` for the pinned context only; `a2a_list_tasks` returns one page of them as `([^`]+)`/.exec(skillSection("Restricted sessions"));
    assert.ok(restricted, "Restricted sessions must document the read-only child's receipts");
    assert.deepEqual(shapeFields(restricted[1]), entryFields);
    assert.deepEqual(shapeFields(restricted[2]), documentedPage);
  });

  it("keeps text and the raw nextPageToken out of every parent-accepted child result", () => {
    const readingSection = skillSection("Reading tasks");
    const accepted = [...readingSection.matchAll(/^\| `(\{[^`]+\})` \|/gm)].map((match) => shapeFields(match[1]));
    assert.deepEqual(accepted, [
      ["taskId", "contextId", "state", "truncated"],
      ["tasks", "hasMore"],
      ["errorCode", "rpcCode?"],
    ]);
    const listEntry = /\| `\{ tasks, hasMore \}` \| Every `tasks` entry is `([^`]+)`/.exec(readingSection);
    assert.ok(listEntry, "Reading tasks must document the parent-accepted list entry shape");
    assert.deepEqual(shapeFields(listEntry[1]), ["taskId", "contextId", "state", "truncated"]);
    assert.match(readingSection, /`hasMore` is a boolean/);
    assert.match(readingSection, /with `text` and `nextPageToken` withheld/);
  });

  it("documents the exact content text of each standard-mode pre-dispatch refusal", async () => {
    const failedWrites = skillSection("Failed writes");

    const rootRefusal = await refusedSend({ rootEndpoint: true }, { agent: "worker" });
    assert.equal(rootRefusal.content[0].text, `A2A error: ${rootRefusal.details.error}`);
    assert.ok(failedWrites.includes(`is exactly \`${rootRefusal.content[0].text.replace('"stub"', '"<gateway>"')}\``),
      `Failed writes must quote: ${rootRefusal.content[0].text}`);

    const codingRefusal = await refusedSend({ rootEndpoint: true, humanOnly: true });
    assert.equal(codingRefusal.content[0].text, `A2A error: ${codingRefusal.details.error}`);
    assert.ok(failedWrites.includes(`is exactly \`${codingRefusal.content[0].text}\``),
      `Failed writes must quote: ${codingRefusal.content[0].text}`);

    const helperFailure = await refusedSend({ headersHelper: [process.execPath, "-e", "process.exit(1)"] });
    assert.equal(helperFailure.content[0].text, `Error: ${helperFailure.details.error}`);
    assert.match(failedWrites, /`content` text begins `Error: headersHelper`/);
    assert.ok(helperFailure.content[0].text.startsWith("Error: headersHelper"));
    assert.ok(failedWrites.includes(`\`${helperFailure.details.error.replace(/code: \d+/, "code: <code>")}\``),
      `Failed writes must quote: ${helperFailure.details.error}`);
  });
});
