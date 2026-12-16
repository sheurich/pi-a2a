# @sheurich/pi-a2a

Pi extension for discovering and talking to [A2A](https://a2a-protocol.org) agents over JSON-RPC 2.0 and Server-Sent Events.

## Overview

`pi-a2a` gives standard Pi sessions thirteen tools that let the model discover configured gateways and remote agents, send them work, stream their replies, answer their follow-up questions, stage files, and list, attach to, check, or cancel tasks. It has zero runtime dependencies: everything is built on Node's `fetch`, `node:http`, `node:fs`, and `node:child_process`.

Security defaults:

- Only `https://` gateways are accepted (`http://` is allowed for `127.0.0.1`, `localhost`, and `[::1]` so you can test locally).
- Redirects are refused (`redirect: "error"`), so credentials are never replayed to another origin.
- Agent Card responses are capped at 64 KiB; RPC and SSE bodies at 4 MiB, and each SSE stream at 2,048 data frames.
- Authentication headers come only from a configured helper command, never from tool parameters, and are restricted to `authorization` and `x-goog-iap-jwt-assertion`. Header values are never written to errors or logs.
- On sends/replies, a withholding decision (HTTP 502 or JSON-RPC `data.reason === "reply_withheld"`) becomes the soft state `reply_withheld`. HTTP 502 on reads or subscriptions is a transport failure.

The package bundles the `a2a-sessions` skill (`skills/a2a-sessions/SKILL.md`), which Pi loads on demand to guide gateway discovery, multi-turn `context_id` sessions, non-happy task states, and untrusted remote replies.
Force it with `/skill:a2a-sessions`, or exclude it with `"skills": []` in the package's settings entry.

## Configuration

Install the package with `pi install npm:@sheurich/pi-a2a` (or `pi install git:github.com/sheurich/pi-a2a`), or add it to `~/.pi/agent/settings.json`:

```json
{
  "packages": ["npm:@sheurich/pi-a2a"]
}
```

Then configure one or more gateways via a user-level JSON config file (`~/.pi/agent/a2a.json`, or `PI_A2A_CONFIG`) and/or environment variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `PI_A2A_CONFIG` | no | Explicit absolute path to a JSON gateway config file. When unset, `$PI_CODING_AGENT_DIR/a2a.json` (or `$HOME/.pi/agent/a2a.json`) is loaded if present. Project/working directories are never searched. |
| `PI_A2A_GATEWAY` | no | Default named gateway from the config file when a tool call omits `gateway`. |
| `PI_A2A_URL` | yes* | Legacy base URL of a single A2A gateway, e.g. `https://agents.example.com`. Agents are expected under `/a2a/{agent}`; the root agent is served from the base URL itself. |
| `PI_A2A_HEADERS_HELPER` | no | Command that prints authentication headers to stdout for legacy `PI_A2A_URL` mode, either as a JSON object or as `Header: value` lines. Run with `execFile` (no shell), a 10 s timeout, and a 64 KiB output cap. Only `authorization` and `x-goog-iap-jwt-assertion` are accepted. |
| `PI_A2A_AGENT` | no | Default legacy agent, or startup agent pin in restricted modes. |
| `PI_A2A_SESSION_MODE` | no | Startup role: `standard` (default), `writer`, or `read-only-child`. |
| `PI_A2A_CONTEXT_ID` | child only | Required startup context pin in `read-only-child`, unless `options.contextId` is supplied. |
| `PI_A2A_PROTOCOL` | no | Wire protocol for legacy `PI_A2A_URL` mode: `auto` (default), `0.3`, or `1.0`. Named gateways configure `protocol` per entry and do not inherit this variable. |
| `PI_A2A_TIMEOUT_MS` | no | Default request timeout in milliseconds (`1`–`3600000`) for `a2a_send`, `a2a_reply`, `/a2a`, foreground attach/list, and restricted task tools. Overrides the built-in defaults (`60000` ms blocking, `600000` ms streaming); overridden per call by `timeout_ms`. |

\* The model may also pass `gateway` (targeting a configured named gateway) or `url` per call (when no legacy `headersHelper` is configured); every URL still has to satisfy the HTTPS/loopback rule.

### Named gateways (`a2a.json`)

Configure multiple independent A2A gateways in `~/.pi/agent/a2a.json` (or the path in `PI_A2A_CONFIG`) so one Pi session can talk to different origins with isolated credentials:

```json
{
  "defaultGateway": "example-gw",
  "gateways": {
    "example-gw": {
      "url": "https://agents.example.com/a2a",
      "headersHelper": "/usr/local/bin/example-gw-headers",
      "description": "Example A2A gateway"
    },
    "coder": {
      "url": "http://127.0.0.1:18081",
      "headersHelper": ["/usr/local/bin/coder-a2a-headers", "--workspace", "dev"],
      "protocol": "1.0",
      "humanOnly": true,
      "description": "Loopback SSH-forwarded Coder workspace (A2A v1.0)"
    }
  }
}
```

Gateway config rules and security invariants:

- **Strict schema:** Top-level keys are `gateways` (required, up to 64 entries), `defaultGateway` (optional, must exist in `gateways`), and `sessionMode` (optional startup role). Gateway names match `[a-z0-9][a-z0-9-]{0,62}`. Each entry accepts only `url` (required, HTTPS or loopback HTTP, no query/fragment/userinfo), `headersHelper` (optional string or string array), `agent` (optional), `rootEndpoint` (optional boolean; `rootEndpoint: true` cannot be combined with `agent`, while `rootEndpoint: false` may coexist with `agent`), `coding` and `humanOnly` (optional booleans; either `true` requires human dispatch on that gateway and matching RPC endpoints), `description` (optional, max 256 chars, no control characters), and `protocol` (optional `"auto"`, `"0.3"`, or `"1.0"`). Static `headers` or secret keys are rejected.
- **File trust checks:** Config files are opened non-blockingly (`O_RDONLY | O_NONBLOCK` → `fstat` → bounded 64 KiB `read`) to avoid TOCTOU races and FIFO hangs. Non-regular files are rejected; on POSIX, the resolved file must be owned by the current user and not group- or world-writable (`mode & 0o022`). (Parent directory permissions are not checked, and mode/ownership checks are skipped on Windows.) An explicit `PI_A2A_CONFIG` must be an absolute path and fails closed if missing or invalid; a dangling symlink at the default `~/.pi/agent/a2a.json` path behaves as absent (`ENOENT`).
- **Executable path safety:** Relative `headersHelper` executables containing `/` or `\` are rejected (use absolute paths or bare `PATH` command names), and named-gateway helpers execute with `cwd` set to the config file's directory (or `$HOME` for programmatic gateways) rather than the active project working directory.
- **Credential & origin isolation:** Standard-mode named gateways never inherit `PI_A2A_URL`, `PI_A2A_HEADERS_HELPER`, `PI_A2A_AGENT`, or `PI_A2A_PROTOCOL`. Passing a different `url` alongside a named gateway (even same-origin with a different path) is refused, and `pinnedOrigin` is always enforced at the client layer.
- **A2A v0.3 & v1.0 wire compatibility:** `"0.3"` uses `/.well-known/agent.json` and `message/send`, `message/stream`, `tasks/get`, `tasks/cancel` (omitting `A2A-Version`, which spec §3.6 defines as `0.3`). `"1.0"` uses `/.well-known/agent-card.json`, sends `A2A-Version: 1.0`, and uses `SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask`, `role: "ROLE_USER"`, and `{ text }` parts. `"auto"` (default) tries v0.3 first and falls back to v1.0 only on HTTP 404/405 for Agent Cards or JSON-RPC `-32601` (Method not found) / `-32009` (`VersionNotSupportedError`) before execution for RPC calls. Response and SSE normalization transparently accepts v0.3 payloads, v1.0 `TASK_STATE_*` / `ROLE_AGENT` / union-wrapped (`task`, `message`, `statusUpdate`, `artifactUpdate`) payloads, and bare Swival SSE event frames.
- **Precedence when `gateway` is omitted:** `options.gateway` → `options.baseUrl` → `PI_A2A_GATEWAY` → `PI_A2A_URL` → `a2a.json` `defaultGateway` → ad-hoc `url` (only when no legacy `headersHelper` is configured). This keeps existing `PI_A2A_URL` setups unchanged when `a2a.json` is added.
- **Multi-gateway reach tradeoff:** Any gateway listed in `a2a.json` can be targeted by model tools via `gateway: "<name>"` (and allowed calls can invoke that gateway's `headersHelper`). Only configure gateways you intend the active Pi session to reach.

Example:

```sh
export PI_A2A_URL="https://agents.example.com"
export PI_A2A_HEADERS_HELPER="/usr/local/bin/a2a-headers --audience agents.example.com"
```

The command string is split into arguments (single/double quotes and backslash escapes are honored) and executed directly, not through a shell. A minimal helper script looks like this:

```js
#!/usr/bin/env node
process.stdout.write(JSON.stringify({ authorization: `Bearer ${process.env.MY_TOKEN}` }));
```

### Restricted sessions

Set `sessionMode` at startup in options, `PI_A2A_SESSION_MODE`, or trusted `a2a.json`. Unknown modes and conflicts between `writer` and `read-only-child` abort startup. Either restricted role wins over `standard`. Neither restricted mode registers `/a2a` or accepts tool-supplied route overrides.

Launchers enforcing a restricted mode must set `PI_A2A_SESSION_MODE` or `options.sessionMode`. Do not rely solely on `a2a.json`: if configuration fails before its `sessionMode` can be read, the extension defaults to `standard` mode and reports the configuration error lazily.

Both restricted modes require one named gateway (`options.gateway` → `PI_A2A_GATEWAY` → `defaultGateway`), a pinned agent (`options.agent` → `PI_A2A_AGENT` → gateway `agent`) — or explicit `rootEndpoint: true` on the gateway entry / `options.rootEndpoint` with no `agent` or `PI_A2A_AGENT` (even empty) to pin a root-endpoint gateway (such as `POST /a2a` with no `/a2a/{agent}` suffix; conflicting explicit `rootEndpoint` values between the gateway entry and `options.rootEndpoint` abort startup, while `rootEndpoint: false` may coexist with `agent`) — a gateway protocol literally `"1.0"`, HTTPS, and an absolute executable as the first `headersHelper` token (no shell or `env` dispatcher). Set none of `PI_A2A_URL`, `PI_A2A_HEADERS_HELPER`, or `PI_A2A_PROTOCOL`, even to empty values. Loopback HTTP is allowed only by the programmatic test option `allowLoopbackInRestrictedModeForTest: true`.

| Mode | Registered tools | Output |
| --- | --- | --- |
| `writer` | `a2a_gateways`, `a2a_send`, `a2a_cancel` | Task receipts `{ taskId, contextId, state }` or `{ errorCode, rpcCode? }`; no remote prose, raw responses, or progress. Send is non-streaming. |
| `read-only-child` | `a2a_gateways`, `a2a_list_tasks`, `a2a_get_task`, `a2a_subscribe` | Raw tool receipts that stay in the child: scoped extracts `{ taskId, contextId, state, text, truncated }` (`text` capped at 4,096 characters), one list page `{ tasks, nextPageToken? }` of those extracts (`nextPageToken` is omitted or empty on the final page), or closed error receipts `{ errorCode, rpcCode? }`. |

All restricted task/context IDs must match `^[A-Za-z0-9._:-]{1,64}$` (the standard limit is 256). Child reads and stream events must match the pinned context, and get/attach events must match the requested task ID. List defaults to the context pin. Restricted error receipts contain a fixed local code and, when applicable, a finite integer JSON-RPC code. Neither mode generates `a2a_reply` guidance.

**Pi launcher contract:** The writer launches a fresh Pi subagent (`subagent({ async: true })` if using native asynchronous wakeup) with `PI_A2A_SESSION_MODE=read-only-child`, `PI_A2A_GATEWAY=<pinned>`, and `PI_A2A_CONTEXT_ID=<pinned>`. Set `PI_A2A_AGENT=<pinned>` for agent-pinned children, or omit `PI_A2A_AGENT` and set `rootEndpoint: true` on the `a2a.json` gateway entry for root-pinned children. The launcher strips `bash`, write/edit and other write-capable host tools and injects only read-only credentials. It keeps two results distinct:

- **Child tool receipt (stays in the child).** The raw receipts in the table above carry bounded `text` and, on a list page, the optional server-supplied `nextPageToken`. Both are untrusted remote data, not instructions. The child quotes or summarizes `text` only in its own operator-facing report and follows `nextPageToken` itself.
- **Parent handoff (metadata only).** The launcher may deliver back to a write-capable parent exactly one of `{ taskId, contextId, state, truncated }`, `{ tasks, hasMore }` (entries of that same shape, `hasMore` a boolean), or `{ errorCode, rpcCode? }`. `text` and the raw `nextPageToken` are withheld. The launcher validates the handoff against the expected task/context and this schema before the parent uses it, and discards anything else.

`a2a_subscribe` runs in the child foreground; `pi-a2a` provides no background watcher or OS sandbox.

In restricted sessions, `a2a_gateways` shows only the startup snapshot: `sessionMode`, `pinnedOrigin`, `configPath`, `configSha256`, `helperPath`, `helperSha256`, `rootEndpoint` when active, and the loopback test flag when active. The config path and hash are `null` for programmatic gateways. The helper runs from its pinned working directory with the startup environment; changes to the helper executable are refused. These are tamper-evidence fields, not an OS trust boundary: the user-owned config and helper can be rewritten for future sessions, and `pi-a2a` does not sandbox the helper or other host processes.

## Standard-mode tools

| Tool | Parameters | What it does |
| --- | --- | --- |
| `a2a_gateways` | *(none)* | Lists configured named gateways (names, URLs, default agent, `rootEndpoint: true` when set, description, and `auth: configured\|none`; never exposes helper commands or credentials). |
| `a2a_agents` | `gateway?`, `url?`, `agent?` | Fetches `GET /.well-known/agent.json` and the `GET /a2a` directory (or a single `GET /a2a/{agent}/.well-known/agent.json`) and lists names, versions, streaming support, and skills. |
| `a2a_send` | `message`, `gateway?`, `agent?`, `url?`, `context_id?`, `stream?` | Starts a task with `message/send`, or `message/stream` (SSE) when `stream` is true. Returns `taskId`, `contextId`, `state`, and the agent's text. |
| `a2a_status` | `task_id`, `gateway?`, `agent?`, `url?` | Calls `tasks/get` and returns the current state, artifacts, and latest agent message. |
| `a2a_reply` | `task_id`, `message`, `gateway?`, `agent?`, `url?`, `context_id?`, `stream?` | Continues a task that is in `input-required` by sending another user message with the same `taskId`. |
| `a2a_cancel` | `task_id`, `gateway?`, `agent?`, `url?` | Calls `tasks/cancel`. |
| `a2a_card` | `gateway?`, `agent?`, `url?` | Fetches one agent's card from `/a2a/{agent}/.well-known/agent.json` (root card without `agent`). |
| `a2a_list_tasks` | `context_id?`, `status?`, `page_size?`, `page_token?`, `include_artifacts?`, `gateway?`, `agent?`, `url?`, `timeout_ms?` | Lists one page of bounded summaries; use `nextPageToken` with unchanged bound filters to continue. |
| `a2a_subscribe` | `task_id`, `context_id`, the optional list filters and route/timeout parameters above | Lists the bound page, verifies the task with GetTask, and follows a live task in the foreground. |
| `a2a_get_task` | `task_id`, `gateway?`, `agent?`, `url?` | Calls `tasks/get` on `/a2a/{agent}`. |
| `a2a_cancel_task` | `task_id`, `gateway?`, `agent?`, `url?` | Calls `tasks/cancel` on `/a2a/{agent}`. |
| `a2a_send_file` | `task_id`, `name`, `content`, `encoding?`, `content_type?`, `gateway?`, `url?` | Stages a file with `POST /files/{task_id}/{name}` (max 8 MiB). |
| `a2a_get_file` | `task_id`, `name`, `gateway?`, `url?` | Downloads a staged file with `GET /files/{task_id}/{name}` (text inline, binary as base64). |

### List and attach

`a2a_list_tasks` accepts `page_size` from 1 to 100, an opaque `page_token` of at most 1,024 bytes, and a real task-state filter (not `unknown` or `reply_withheld`). It does not paginate automatically. `a2a_subscribe` requires an explicit task and list context (the context may be omitted by a pinned child). A miss on a page with an incoming or outgoing token does not imply the task does not exist. GetTask is authoritative: ended/paused tasks are returned immediately; live tasks are subscribed to until turn end. A v1 terminal refusal before SSE begins is checked with one more GetTask. Malformed or prematurely interrupted SSE is an error, not success.

List/attach tools obtain fresh authentication for each wire request, including negotiation and the terminal-race read, so single-use assertions are not replayed. The helper, RPCs, and foreground subscription share the tool timeout and cancellation signal.

### Multi-agent routing

`agent` is an optional name matching `[a-z0-9][a-z0-9-]{0,62}` (for example `research`, `code-review`, `incident-triage`, `main`). It resolves to `<base>/a2a/<agent>` for JSON-RPC and `<base>/a2a/<agent>/.well-known/agent.json` for the card. Anything else (uppercase, `/`, `..`, `.`, encoded separators) is rejected before any request is made. The default comes from `PI_A2A_AGENT`.

Only the root well-known card lookup in `a2a_card` and `a2a_agents` strips a trailing `/a2a` (optionally followed by slashes) from the base path. For example, `https://agents.example.com/prefix/a2a` looks for the root card at `/prefix/.well-known/agent.json` or `/prefix/.well-known/agent-card.json`. The directory and named agents still resolve under the configured base: `/prefix/a2a/a2a` for the directory and `/prefix/a2a/a2a/{agent}` for named RPC, with named card paths appended to the named RPC URL.

The slash command `/a2a [-g <gateway>] [@agent | --agent <agent>] [--context <contextId>] [--no-stream] <message>` sends a message, `/a2a card [-g <gateway>] [@agent | --agent <agent>]` (or `/a2a -g <gateway> card [@agent]`) shows a card, `/a2a gateways` lists configured gateways, and `/a2a handoff`, `/a2a attach`, and `/a2a pull` move a coding session between machines (see [Coding session handoff](#coding-session-handoff)), when the host supports `registerCommand`. `--gateway` is the long form of `-g`. Put options before the free-text message. Use `--` to end option parsing when the message starts with an option, for example `/a2a -- --literal text`.

`/a2a` shows progress while it waits. A footer status (`ctx.ui.setStatus("pi-a2a", …)`) appears as soon as the command starts, and a `sending` notice follows once the route check and `headersHelper` succeed. Messages are sent with streaming (`message/stream` or `SendStreamingMessage`) by default, so the footer follows the task state (`submitted`, `working`, …) with the elapsed seconds; it shows only the normalized task state, never text from the agent. The status is cleared when the command finishes or fails. Streaming sends use the streaming timeout (`600000` ms unless `PI_A2A_TIMEOUT_MS` is set).

In the interactive TUI, the result of each `/a2a` command stays in the transcript as its own entry (`pi.appendEntry` with a registered renderer), so a later command does not replace an earlier result. The entry is shown with terminal control characters removed, keeps at most about 32,000 characters and 400 lines (the middle of a longer result is removed and marked, so the heading and the closing session handle or apply command stay visible), and is never part of the model's context. Exclusion from the model is not confidentiality: the entry is written to the session file and travels with it, so session export, sharing, and bug reports include it, and other extensions that read session entries can see it. Remote text is not filtered for secrets. Do not share a session that holds a sensitive reply. In other modes, or on a host that cannot store or render entries, the result is shown as a notice instead. `/a2a --help` or `/a2a -h`, and `--help` or `-h` alone after `handoff`, `attach`, or `pull`, print the usage.

If the server refuses the streaming method itself before processing the message, `/a2a` resends the message once as a blocking request with the same `messageId`. Only one response counts as such a refusal, and only when no stream event was received: a JSON-RPC 2.0 error `-32601` or `-32004` whose `id` equals the request `id`, with no `result`, on HTTP `200`, `400`, `404`, `405`, or `501` (as an SSE frame, it must be the first JSON frame).

Any other failure is reported without a resend, so a turn is not dispatched twice. That includes the same error codes on another status such as `503`, an error with a different or missing `id`, a `404` that carries a task, and any HTTP `404`, `405`, `406`, `415`, or `501` without such an error (streaming and blocking sends share one JSON-RPC URL, so the status alone does not single out the streaming method). A non-JSON response body is never quoted in the error; the notice reads `A2A streaming endpoint returned malformed JSON (HTTP <status>)`. Pass `--no-stream` to send a blocking request from the start.

A streaming send whose SSE stream ends without any A2A event (for example, only keep-alive comments) fails as interrupted. It is never reported as sent, and it is not resent. This also applies to `a2a_send` and `a2a_reply` with `stream: true`.

### Human continuation of coding sessions

To continue an existing coding session that another A2A client started, use the same route in standard-mode Pi and pass the session's original context ID, for example:

```text
/a2a --gateway example-gw --agent coding --context ctx-example-1 Continue reviewing the patch
```

If the gateway URL already points to `/a2a/coding`, omit the agent. The context ID is a single unquoted token of 1–256 characters (`A–Z`, `a–z`, `0–9`, `.`, `_`, `:`, `-`), cannot start with `-`, and is sent verbatim as `message.contextId`. The slash command requires `--context` on known coding routes.

With `--context`, `/a2a` shows a reply only after the server itself returned that context ID, in the reply or in at least one stream event. An event that omits the context ID does not count as confirmation, a reply that never returns it fails with `SendMessage did not confirm the requested contextId`, and any different context ID fails with `SendMessage returned a mismatching contextId`. A withheld reply cannot confirm its context, so it is still reported as withheld, but with only the fixed notice `Agent withheld its reply before confirming the requested contextId` in place of the remote error message, and without partial text, a `taskId` line, or a `contextId` line, unless an earlier stream event confirmed the context.

Pi blocks model-callable `a2a_send` and `a2a_reply` before dispatch if the resolved agent is `coding`, a `coding` path segment follows `/a2a/` in the resolved RPC URL, or the selected named gateway sets `coding: true` or `humanOnly: true`. `coding` and `humanOnly` are equivalent human-dispatch flags: either one set to `true` requires `/a2a --context <contextId>`. The flags also protect matching RPC endpoints reached by another route form, including direct URLs, legacy defaults, and named aliases. A flagged gateway with an `agent` or `rootEndpoint: true` protects that exact endpoint; a flagged gateway without either also protects routes under its `/a2a/` directory. Dispatch checks fail closed if an explicitly configured or existing gateway config cannot be loaded. Restricted writers return `coding_requires_human_a2a` for such a route and do not register `/a2a`. Existing read-only inspection tools remain available according to session mode, including `a2a_get_task`, `a2a_list_tasks`, `a2a_status`, `a2a_card`, and `a2a_subscribe` in standard mode. `a2a_cancel`, `a2a_cancel_task`, and `a2a_send_file` are outside the dispatch guard.

This is a **client-side control**, not ingress authorization: ingress cannot distinguish human `/a2a` from model `a2a_send`. The guard cannot infer unknown server-side aliases or protect calls outside these Pi tools. Explicitly mark named gateways with nonstandard coding routes and enforce credentials and route authorization at ingress.

In `standard` mode, targeting a named gateway configured with `rootEndpoint: true` refuses any tool-supplied `agent` before invoking `headersHelper` or making network requests; omit `agent` to route directly to the gateway's normalized URL. `a2a_gateways` reports `rootEndpoint: true` on those entries.

### Coding session handoff

Three human-only slash subcommands move a coding session between this checkout and a remote coding agent. They are never model-callable. `/a2a attach` and `/a2a pull` keep remote content out of the session: `/a2a attach` makes no request and shows no remote text, and `/a2a pull` shows file names, counts, digests, and screen results, never patch hunks. This quarantine is specific to those two commands: in standard mode, `a2a_get_task` (and `a2a_list_tasks` with `include_artifacts`) still returns bounded artifact text, patch artifacts included, into the calling session. Only running those reads in a `read-only-child` session keeps that text out of a write-capable parent (see [Restricted sessions](#restricted-sessions)).

| Command | What it does |
| --- | --- |
| `/a2a handoff [-g <gateway>] [--agent <agent>] [--context <contextId>] [--patch] [--summary <text>]` | Captures the current branch, `HEAD`, `git diff --shortstat`, and a bounded `git status --porcelain` (untracked files are counted, never uploaded), sends one turn whose `message.metadata.codingContext` is `{ repo?, baseCommit, branch, basePatchRef?, basePatchSha256? }`, and prints the resumable handle (`gateway`, `agent`, `contextId`, `taskId`), a `pi-a2a://attach?…` deep link, and the matching `/a2a attach` command. Requires a named gateway. `--summary` takes the rest of the line. |
| `/a2a attach --gateway <gateway> [--agent <agent>] --context <contextId>` | Validates the handle exactly as a `read-only-child` would at startup (HTTPS, `protocol: "1.0"`, absolute `headersHelper`, pinned agent or `rootEndpoint: true`, `contextId` within 64 characters) without any network request, then prints the handle, the deep link, and the child's environment binding. It never reads remote text into the current session. |
| `/a2a pull --gateway <gateway> [--agent <agent>] --context <contextId> [--task <taskId>] [--apply --sha256 <sha256>]` | Fetches the task's `unified_patch` artifact (`GetTask`; without `--task`, the context must list exactly one `completed` task on a single, unpaginated page) and previews it: byte count and SHA-256, the `session_manifest` check, a per-file `+`/`-` list, the path check, and the secret scan. An applicable preview ends with the exact `--apply --sha256 <sha256>` command to run. Without `--apply` nothing is written. |

`--patch` on `/a2a handoff` uploads the unified diff of tracked changes against `HEAD` (`git diff HEAD`) **before** the turn is sent, with `POST <rpcBase>/patches` carrying JSON `{ baseCommit, branch, repo?, sha256, bytes, patch }`. The receipt `{ patchRef, sha256, bytes, expiresAt? }` must echo the local SHA-256 and byte count or the handoff stops. Upload happens only after every screen passes:

- **Size:** at most 256 KiB; larger patches are refused, never truncated.
- **Paths and structure** (`validatePatchPaths`, exported from `@sheurich/pi-a2a/handoff` and pure): refuses any NUL byte, absolute paths, `..` or `.` segments, backslashes, quoted or control-character paths, any file mode other than exactly `100644` or `100755` on every `old mode`, `new mode`, `new file mode`, `deleted file mode`, and `index … <mode>` line (so symlink `120000`, submodule `160000`, and non-canonical spellings such as `0120000` are all refused), renames and copies that declare no mode, binary patches, combined diffs, malformed hunks, and any path segment matching `.git`, `.gitattributes`, `.gitmodules`, `.github`, `.pi`, `.ssh`, `.env*`, `*secret*`, or `*token*`, or any file named `*.pem`, `*.key`, `id_*`, `Makefile`, `Dockerfile`, or `*.sh` (case-insensitive). Each `diff --git` or plain `---` header starts its own file record, and the `diff --git`, `rename`/`copy`, and `---`/`+++` paths of one record must agree; ambiguous or mismatched headers are refused.
- **Secrets:** `gitleaks detect --pipe --no-banner --redact --log-level error --ignore-gitleaks-allow` reads the patch on stdin from an empty temporary directory with a minimal environment (`PATH` only, plus `HOME` and `TMPDIR` pointing at that directory), so no repository `.gitleaksignore`, `.gitleaks.toml`, `gitleaks:allow` comment, `GITLEAKS_CONFIG`, or other ambient override can weaken it. The scan fails closed: a missing `gitleaks` binary, a non-zero exit, a scanner that exits before reading the whole patch, a deadline overrun (the scanner is sent `SIGTERM`, then `SIGKILL`, and is refused even if it exits 0 anyway), or a detected leak all refuse the patch. Scanner output is never shown. The scanner itself is trusted to consume its whole stdin before exiting 0; `pi-a2a` verifies that the patch was fully delivered, not that the scanner read it.

`/a2a pull` runs the same path and secret screens on the incoming patch and verifies a `session_manifest` artifact when the task has one (`complete: true`, not `truncated`, `patchSha256` and `totalBytes` matching the artifact bytes, a full-commit `baseCommit`). Preview works without a manifest. `--apply` requires `--sha256 <sha256>` equal to the fetched patch's SHA-256, which binds the apply to the exact bytes the preview showed (a different digest is refused, and the preview prints the complete command), and requires a verified `session_manifest` with a `baseCommit` that exists locally; it never falls back to the local `HEAD`. It refuses before any network request if `git status --porcelain` is not empty, refuses any patch that failed a screen, and then applies with `git apply --check` followed by `git apply` **only** inside a brand-new `git worktree add --no-checkout -b a2a-pull/<context>/<task>-<suffix>` created in the OS temp directory (or `options.pullWorktreeDir`) and populated with `git reset --hard HEAD`. Every git invocation (including `git status`, `git worktree list|remove`, `git show-ref`, `git rev-parse`, and the cleanup's `git branch -D`) runs with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, so no repository hook (`post-checkout`, `reference-transaction`, …) or fsmonitor executes. The configured filter drivers are enumerated with `git config --get-regexp '^filter\..*\.(smudge|clean|process)$'`, first in your checkout (the preflight `git status` runs with them emptied) and again from inside the new worktree once it is registered but before any file is written (so drivers that an `includeIf "onbranch:…"` or `includeIf "gitdir:…"` reveals only there are caught too); `git reset --hard`, `git apply --check`, and `git apply` run with `filter.<driver>.smudge=`, `.clean=`, and `.process=` emptied for `lfs` and every configured driver (verified against the effective config; a driver that cannot be disabled refuses the apply), so no `.gitattributes` filter executes either. Your active checkout and its branch are never modified; if `git worktree add` or `git apply` fails, the new worktree, branch, and directory are removed again, then exactly that branch ref (`git show-ref --verify`) and canonical worktree path (`git worktree list --porcelain -z`) are probed, and any cleanup step that fails or cannot be verified is named in the error. No repository-wide `git worktree prune` is run. The printed worktree path is for inspection; `pi-a2a` never runs code from it.

Git runs through `execFile` with no shell, `GIT_TERMINAL_PROMPT=0`, and `GIT_OPTIONAL_LOCKS=0`, and with `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_GLOBAL`, and `GIT_CONFIG_SYSTEM` removed from its environment, so the ambient environment cannot redirect which checkout is captured, checked, or written. The `repo` field is `origin`'s URL with any userinfo, query, and fragment removed. This is client-side screening: the gateway still has to authenticate the caller, bind patch receipts to `(repo, baseCommit)`, and verify `baseCommit` is reachable on its side.

### Task file staging

`task_id` and `name` must each be a single path segment (letters, digits, `.`, `_`, `-`; no `/`, `\`, `..`, `%`, `?`, `#`), so they cannot traverse out of `/files/{task_id}/`. Files are posted as raw bytes, with `application/octet-stream` unless `content_type` is given.

### Credential pinning

When `PI_A2A_HEADERS_HELPER` is set, a tool-supplied `url` must have the same origin as `PI_A2A_URL`. This applies to every tool, including the file tools. The extension also passes `pinnedOrigin` to the client, which refuses any call whose base URL has a different origin. Redirects are never followed.

Task states surfaced to the model: `submitted`, `working`, `input-required`, `completed`, `failed`, `canceled`, `rejected`, `auth-required`, `unknown`, and `reply_withheld`. When a result is `input-required`, the tool output tells the model to continue with `a2a_reply`.

In `standard` mode, streaming `a2a_send` and `a2a_reply` show recent timestamped activity in Pi. Expand the tool result to see the retained progress trail. If an interrupted stream has a known `taskId`, the error includes it; the remote task may still be running. Use `a2a_status` or `a2a_cancel` with that ID and the same gateway and agent.

The underlying client is exported for direct use:

```js
import { discoverAgents, sendMessage, listTasks, getTask, subscribeToTask, attachTask, cancelTask, sendFile, getFile } from "@sheurich/pi-a2a/client";
// getTask(baseUrl, { taskId, agent }), cancelTask(baseUrl, { taskId, agent }),
// sendFile(baseUrl, { taskId, name, content }), getFile(baseUrl, { taskId, name })
// All accept `pinnedOrigin` to refuse calls to any other origin.

const { agents } = await discoverAgents({ baseUrl: "https://agents.example.com" });
const reply = await sendMessage({
  baseUrl: "https://agents.example.com",
  agent: agents[0].agent,
  message: "Summarize today's open incidents",
  stream: true,
  onEvent: (event) => console.error(event.kind, event.state ?? ""),
});
console.log(reply.state, reply.text);
```

`listTasks` returns `{ tasks, nextPageToken }`; `subscribeToTask` and `attachTask` both accept `taskId`, `contextId`, and an optional `onEvent`. Specify `protocol: "1.0"` for an exclusively v1 gateway. For gateways that consume assertions once, direct client callers can use `fetchImpl` to obtain fresh credentials for each request, preserving the supplied origin, redirect policy, and signal. Only direct `sendMessage` callers may supply a `messageId`; otherwise the client generates one UUID per invocation and reuses it within that invocation's protocol negotiation.

## Development

```sh
npm test
```

The test suite spins up loopback mock gateways with `node:http` and includes both `test/a2a.test.mjs` (unit & extension tests) and `test/a2a-spec-conformance.test.mjs` (A2A v1.0 specification conformance suite pinned to `a2aproject/A2A@5f931b8a`, covering §3.6 `A2A-Version` negotiation, §5.4 error codes `-32001..-32009`, §9 JSON-RPC/SSE bindings, and §4 data model enums). It runs offline and needs no `node_modules`.

Layout:

- `src/client.mjs` — A2A JSON-RPC/SSE client (`discoverAgents`, `getAgentCard`, `sendMessage`, `listTasks`, `getTask`, `subscribeToTask`, `attachTask`, `cancelTask`, `sendFile`, `getFile`, `sendPatch`, `parseSseStream`)
- `src/gateways.mjs` — named gateway config loader and fail-closed validator
- `src/handoff.mjs` — coding session handoff helpers (`parseHandoffArgs`, `validatePatchPaths`, `scanPatchForSecrets`, `captureWorkingTree`, `createPullWorktree`, `buildSessionLink`)
- `src/headers-helper.mjs` — helper command runner with strict header allowlist
- `src/extension.mjs` — Pi tool registration (`registerPiA2aExtension`)
- `src/pi-entry.mjs` — Pi package entrypoint that supplies the terminal text renderer
- `src/extension.d.ts` and `src/client.d.ts` — type declarations
- `test/a2a.test.mjs` — `node:test` suite with mock gateway

Requires Node 20 or later. Licensed under MIT.
