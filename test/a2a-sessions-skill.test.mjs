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
});
