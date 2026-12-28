# @tedix/worker-kit

Small, direct-import primitives shared by Tedix Cloudflare Workers. The package
owns transport-edge mechanics, not application policy:

- `@tedix/worker-kit/request-auth` — trusted service-binding detection, Bearer
  parsing, inbound trust-header hygiene, and timing-safe shared-secret
  comparison. This is the single Bearer parser for Worker request edges;
  application and identity packages do not keep local copies.
- `@tedix/worker-kit/cors` — reusable MCP CORS constants and strict origin
  matching.
- `@tedix/worker-kit/errors` — consistent JSON 404/500 handling for Hono
  Worker entrypoints.
- `@tedix/worker-kit/crypto` — `sha256Hex`, `timingSafeEqual`,
  `deriveHkdfHmacKey`, `hmacSha256`: the single owners of the Web Crypto
  one-liners Workers used to copy per file. Base64url lives in
  `@tedix/auth/utils`.
- `@tedix/worker-kit/sleep` — `sleep(ms, signal?)`, which rejects with an
  `AbortError` when the signal aborts. Clamped variants stay with their callers.
- `@tedix/worker-kit/telemetry` — optional writes isolate synchronous throws,
  rejected promises and lifetime scheduling failures. Diagnostics are limited
  to one per sink per minute per isolate and omit request data and thrown values.
  `runWithTelemetrySpan` keeps tracer failures separate from the operation's
  result and runs the operation once, including when the tracer never settles.
  Required policy and persistence writes must not use these helpers.
- `@tedix/worker-kit/error-message` — `errorMessage(error)`: `error.message`
  for an `Error`, `String(error)` otherwise. Variants that walk `cause` or
  substitute fallback text stay with their callers. Record guards
  (`isRecord`, `asRecord`) live in `@tedix/api-contract/utils/is-record`.
- `@tedix/worker-kit/text` — `oneLine(text, limit?)`, `optionalString(value)`
  (non-empty, unchanged) and `trimmedString(value)`.
- `@tedix/worker-kit/with-timeout` — `withTimeout(promise, ms, label)` rejects
  with "<label> timed out after <ms>ms".

Import these subpaths directly; the package has no root barrel. `package.json`
`exports` holds the full list.

## Same name, different behavior

Path reads and writes shared by adapters live in
`@tedix/api-contract/utils/object-path`, and the skill address in
`@tedix/api-contract/utils/skill-slug`. These helpers keep their own version on
purpose. Do not merge them into the shared one:

| Helper         | Where                                          | Why it differs                                                                 |
| -------------- | ---------------------------------------------- | ------------------------------------------------------------------------------ |
| `getByPath`    | `apps/mcp` `path-utils`                        | Brackets are part of the key, and a number can name an object field.           |
| `setByPath`    | `apps/api` `custom-adapter-paths`              | Understands `[0]` and creates arrays.                                          |
| `setByPath`    | `apps/mcp` `path-utils`                        | Writes `null` and `undefined`, which the shared one skips.                     |
| `setByPath`    | `api-contract` `adapter-bindings`              | Throws on an unsafe path, so a bad secret binding is never ignored.            |
| `oneLine`      | `apps/api` `workspace-schedules`               | Keeps only the first non-empty line, and returns `null` for none.              |
| `oneLine`      | `apps/os` `machine-activity`                   | Cleans machine output before joining lines.                                    |
| `oneLine`      | `apps/workspace-do` `web-extraction`           | Decodes HTML entities first.                                                   |
| `oneLine`      | `api-contract` `office-file-blocks`            | Joins line breaks only; spacing inside a line is document content.             |
| `oneLine`      | `packages/cli` `agent-status-text`             | Turns control characters into spaces and trims before "…".                     |
| `slugify`      | `apps/api` `utils/app`                         | Punctuation becomes a dash; saved app and tedi addresses use it.               |
| `slugify`      | `apps/cms` `blog-generation-model`             | Turns accented letters into plain ones and allows 80 characters.               |
| `stringField`  | `apps/api` `delegation-request`                | Reads a key, refuses blank text and keeps the original spacing.                |
| `stringField`  | `apps/api` `app-reference-maintenance-entries` | Reads a key from a typed entry and returns `null`.                             |
| `stringField`  | `apps/api` `graph-canonical-mapping`           | Throws when a required graph field is missing.                                 |
| `stringField`  | `apps/tedi-runtime` `durable-codemode`         | Throws, and limits the length.                                                 |
| `stringField`  | `packages/db` `aggregate-app-links`            | Reads a key from an unknown value and returns `undefined`.                     |
| `stringField`  | `apps/cms` templates                           | Templates are copied into customer sites and cannot import workspace packages. |
| `errorMessage` | `apps/api` `kernel/runtime-shared`             | Joins the whole `cause` chain; retry checks read it.                           |
| `errorMessage` | `apps/api` `mcp-client-connect`                | Adds the HTTP status or timeout from the MCP SDK.                              |
| `errorMessage` | `apps/os` `orpc-error`, `apps/cms` scripts     | Falls back to the caller's sentence.                                           |
| `errorMessage` | `apps/tedi-runtime` `billing-policy-denial`    | Never throws, whatever was thrown.                                             |
| `errorMessage` | `mcp-shared` `task-polling`, `apps/widget`     | An unknown (`mcp-shared`) or empty (`widget`) value gives empty text.          |
| `withTimeout`  | `apps/tedi-runtime` `with-timeout`             | Rejects with `TimeoutError`; callers and failure labels test for it.           |
| `withTimeout`  | `apps/api` `retention-summary`                 | Resolves to "timeout", so a slow step is a result and not a failure.           |
| `withTimeout`  | `apps/api` `decision-graph-reads`              | Aborts the read through its signal.                                            |
| `withTimeout`  | `packages/cli` `command-helpers`               | The label is the whole message, and it can run a clean-up.                     |
| `withTimeout`  | `apps/mcp` `gateway-call-utils`                | Fixed message for a change-record write.                                       |
| `decodeText`   | `apps/mcp` `secret-egress-files`               | Returns `null` for binary bytes, so they are not scanned as text.              |
| `decodeText`   | `apps/tedi-runtime` `search-replace`           | Vendored Cloudflare code, kept as published.                                   |
| `decodeText`   | `apps/workspace-do` `web`                      | Follows the page's charset header.                                             |
| `decodeText`   | `api-contract` `office-xml`                    | Reads UTF-16 and older single-byte exports.                                    |
| `sha256`       | `apps/api` `tool-schema-projection`            | Synchronous Node hash; thousands of small values are hashed per run.           |
| `sha256`       | `apps/api` `opensearch-audit-sink`             | Hashes the sorted JSON of a value through `sha256Hex`.                         |
| `sha256`       | `apps/docs` `authoring`                        | Returns the hash already in the file evidence.                                 |
| `sha256`       | repository and CLI scripts                     | Synchronous hash of a file or bytes.                                           |
| `sha256`       | `apps/session-broker` test                     | Builds the `sha256-` base64url form the broker receives.                       |
| `sha256Hex`    | `agent-governance` `hash`                      | A public package with no workspace dependencies.                               |

## Local copies that stay

Counted on 2026-12-28. One-line checks that behave like `isRecord`, `asRecord`,
`optionalString` or `trimmedString`: 90 before the clean-up, 23 after. Inline
`crypto.subtle.digest` calls: 171 before, 51 after.

The 23 checks that stay:

- Cannot import a workspace package (10): the six `apps/cms` templates, the
  `apps/docs` template, the `skill-runtime` `trajectory-mining` example, and
  `agent-governance` and `deploy-values`, which take no workspace dependencies.
- Narrow to a more specific type (5): `hook-json` `isObject`, the two
  repository scripts `check-package-boundaries` and `dev-local`,
  `guest-app-content` `isAppCallAnswer` and `app-reference-maintenance-entries`
  `isEntry`.
- Do more than the shared check (8): `skill-tedi-move` `record`,
  `governed-learning` `objectValue`, `owned-channel-authorization`
  `recordFromDbJson`, `transcript-reducer` `parseChunkBody` and
  `identity-readiness` `fileObject` also read JSON text; `format-trace-branches`
  unwraps `trace`; `boundedId` and `shortText` cap the length, and
  `commandSummaryLabel` cuts the text.

Checks that answer differently for some input also stay: they return `null`
instead of `undefined` (or the reverse), give `{}` or `""` for a wrong type, or
accept an empty string.

The 51 digest calls that stay: tests that compute the expected value on their
own (8); UUIDs that set version bits in the bytes before encoding (14);
base64url output (7); raw bytes used as key material (2); a number read from the
bytes, `lesson-holdout` (1); CMS templates, the `planning-board-sync` example and
`agent-governance`, which cannot import this package (16); and this package's own
`sha256Hex` and request comparison (3).

## Logger (`@tedix/worker-kit/logger`)

Typed structured logger for Tedix Workers. Its reason to exist is a type, not a
feature: **logging a secret is a compile error.**

## The prohibition

`ReservedLogField` names twelve fields. `ProhibitedFields` re-types every one a
caller declared as `?: never`, so supplying a value for it fails to typecheck:

```ts
log.info("credential resolved", { event: "cred.resolved", token: accessToken });
//                                                        ^^^^^
// Type 'string' is not assignable to type 'undefined'.
```

Six of the twelve are secret-bearing (`body`, `header`, `headers`, `prompt`,
`secret`, `token`); six are emitter-owned (`component`, `error`, `errorStack`,
`exception`, `event`, `message`) and reserved so a caller cannot shadow the fields the logger
writes. `component`, `event`, and `error` are re-opened at exactly the call
sites that own them. When `error` is supplied, the logger keeps its existing
`error` and `errorStack` fields and adds a bounded `exception` object containing
type, message, stack, cause chain and aggregate errors. The shared Hono error
handler uses this logger for uncaught request failures. Other direct `console`
call sites do not inherit the structured shape until migrated.

## Public surface

One entrypoint, `@tedix/worker-kit/logger` (no barrel):

| Export                                             | Kind     | Purpose                                                               |
| -------------------------------------------------- | -------- | --------------------------------------------------------------------- |
| `createLogger<Fields>({ component, ...defaults })` | function | Module-scoped logger. `component` is a stable dot-separated identity. |
| `Logger<Fields>`                                   | type     | `with()`, `debug()`, `info()`, `warn()`, `error()`.                   |
| `ReservedLogField`                                 | type     | The twelve prohibited names.                                          |
| `LogValue`                                         | type     | What a structured field may hold.                                     |
| `LogLevel`                                         | type     | `"debug" \| "info" \| "warn" \| "error"`.                             |

Each consumer declares its own field vocabulary and the logger is generic over
it, so a field name means the same thing everywhere in a package and nowhere
does an ad-hoc `Record<string, unknown>` leak in:

```ts
// apps/mcp/src/log.ts
export type McpLogFields = {
	appSlug: string;
	outcome: "ok" | "denied" /* ... */;
};
export const createMcpLogger = (component: string) =>
	createLogger<McpLogFields>({ component });
```

`with()` returns a new logger with extra fields; the parent is unchanged. Call
details override inherited fields; `component` never moves.

## Output shape

One `console[level]` call, one object argument, per log:

```json
{
	"component": "mcp.auth.cimd",
	"event": "cimd.blocked_domain",
	"cimdHost": "evil.example",
	"outcome": "denied",
	"message": "Blocked CIMD resolution"
}
```

Workers Logs promotes the object's own keys to queryable fields; Logpush
`workers_trace_events` → R2 carries it as
`logs[].message[0]`, queryable with Log Explorer or R2 SQL. The level is
deliberately **not** a field: `logs[].level` already records it, so adding one
would only create a name that could collide. The public
[What an agent may do and who approves](../../docs/public/workers-and-governance.md) overview
describes what Tedix records.

Nothing is lost relative to `console.log("[Auth/CIMD] Blocked " + host)`. What is
gained is that `cimdHost` is a field you can group by instead of a substring you
have to regex out of prose.

## Logging plane vs analytics plane

These are two planes and this package is only one of them. Do not merge them and
do not route one through the other.

|             | **Logging** (this package)                      | **Analytics** (`apps/mcp/src/mcp/utils/analytics.ts`)      |
| ----------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Sink        | `console.*` → Workers Logs → Logpush → R2       | Analytics Engine (`ANALYTICS`) + `audit_events`            |
| Retention   | 7 days hot, durable in R2 after Logpush         | AE retention; `audit_events` is immutable and permanent    |
| Sampling    | Unsampled at emit                               | **Sampled** — inner rows can be dropped                    |
| Unit        | A diagnostic line about _how the code behaved_  | A business event about _what a caller did_                 |
| Read for    | "Why did this request fail / take that branch?" | "How many tool calls, what latency, who ran it?"           |
| Cardinality | Free — arbitrary diagnostic fields              | Constrained by AE blob/double slots and the audit contract |
| Authority   | None. Never a compliance or billing record.     | `audit_events` is the authoritative who-did-what lane      |

Rule of thumb: if a dashboard, a service-level objective (SLO), or an audit answer depends on it, it is
an **event** and belongs in `trackMcpEvent` / `emitMcpAuditEvent`. If an on-call
engineer reads it while chasing a specific failure, it is a **log** and belongs
here. The table above is the exported contract for this package's split.

The two share a vocabulary on purpose. `apps/mcp/src/log.ts` reuses
`McpEvent["authType"]` from the analytics module so a log line and an analytics
row label the same caller identically — same names, different plane.

## Runtime neutrality

No Node globals, no Workers-only APIs — only `console`. It bundles into a Worker
and runs unchanged in a plain Node Vitest environment.

## Provenance

The logger's reserved-field type machinery is adapted third-party code; its
source and license are recorded in `THIRD_PARTY_NOTICES.md`. Two ambient-context
pieces of the original are deliberately omitted:

- The `AsyncLocalStorage`-backed `createObservabilityContext`. It requires
  `node:async_hooks`, which breaks the runtime-neutrality rule above, and its
  context does not survive RPC, hibernation, or Durable Object (DO) restart — the exact
  boundaries Tedix Workers are built out of. `with()` covers the cases that
  matter without an ambient store that quietly empties.
- The context-reading seam that exists only to serve that store.
