---
summary: "apps/os scoped rules: one key namespace per domain, the Cap'n Web lane's hibernation constraint, the hand-written Worker, and the app-local Kumo boundary"
read_when:
  - Touching anything under apps/os/
  - Adding a useQuery/useMutation, or any invalidateQueries/setQueryData call
  - Changing the /capn, /collab, or session-broker paths in src/worker.ts
  - Adding or changing a WebMCP tool module (src/components/*-webmcp-tools.ts)
  - Adding a new view, route, Output kind, or editor surface
  - Proposing a framework change (TanStack Start, Remix 3, TanStack DB)
title: "apps/os agent guide"
---

# apps/os Agent Guide

Root rules live in `/AGENTS.md`. This file owns only what is specific to Tedix
OS — the constraints that are load-bearing, silent when broken, and expensive to
rediscover.

Start with `apps/os/README.md` for the product and development loop,
`src/worker.ts` for routing, and `src/components/kumo/` for UI adapters.

`apps/os` is a **client-rendered Vite + React SPA** on TanStack Router (file
routes, `autoCodeSplitting`) and TanStack Query, served by a hand-written
Cloudflare Worker at `src/worker.ts`. It is not a framework app and deliberately
so. Change that only for a measured need; the current boundaries are below.

## Run a unit test file

In test files, import test APIs from `"vite-plus/test"`, not `"vitest"`.
`scripts/check-package-exports.ts` enforces this in `lint:repo`.

From the repository root, pass the path relative to `apps/os`:

```sh
bun run --cwd apps/os test:unit src/components/decision-deck-app.test.tsx
```

## One key namespace per domain

This is the rule that breaks silently.

Server reads cache under **contract-derived** keys from `osQuery` (the
`createTanstackQueryUtils` client in `src/lib/os-query-options.ts`), which encode
endpoint identity plus the complete validated input. The legacy alternative is a
hand-written array literal like `["os-outputs", workspaceId]`.

React Query matching is **prefix-based**, so those namespaces are **disjoint**. A
generated partial key such as `osQueryKeys.outputs()` can never reach a
hand-written literal, and a literal can never reach a generated key. The moment a
domain's _writer_ (realtime, a mutation's `onSuccess`) lives in one namespace and
one of its _readers_ lives in the other, that reader renders stale data forever:
no error, no retry, no refetch, nothing in a log.

Example: an open canvas document kept rendering the revision it loaded with.

**Corollary — a domain moves whole or not at all.** Migrating one reader of a
domain while its writer stays hand-written _creates_ the defect. If you cannot
move every reader and every writer in one commit, move none of them.

Enforcement is in two halves, and neither subsumes the other:

- **Static:** `scripts/lint-os.ts` (runs in `lint:repo`) fails any new
  inline `queryKey` literal, including positional `setQueryData` keys and
  literals hidden in a ternary. The former exceptions are fully migrated;
  the rule directly rejects handwritten keys without an allowance ledger.
- **Test:** `src/lib/realtime-projections.test.ts` fails on any array literal
  headed by a realtime domain's old hand-written key, including an aliased one.

Known gap, deliberately shipped: the static rule matches key-shaped identifiers,
so an aliased key (`const k = ["os-thing", id]; useQuery({ queryKey: k })`) is
not flagged outside the realtime domains.

**Exact-key writers move with their readers.**
`src/lib/realtime-cache-patchers.ts` patches with `setQueryData` by exact key, and
`reconcileLiveWorkspace` (`src/lib/live-workspace-projection.ts`) invalidates
with `exact: true`. Those writers must move in the same commit as their
readers.

## Activity and Work reads are pushed, not polled

Add `meta: LIVE_QUERY_META` (`src/lib/live-meta.ts`; `workRefreshOptions` has
it) to a Work or Activity read instead of a `refetchInterval`.
`src/lib/live-changes.ts` holds one change stream per tab and reads those
queries again on a notice, and after every (re)connect. The server rechecks the
caller's membership before each notice; a notice carries no data.

A read updates this way only if its writer announces: Work Item records do
already, and other writers call `announceCommittedSupervisorChange` from
`@tedix/db/core-store/work-change` after their write commits.

Unread counts use the same stream: writers call `announceUnreadChange`, and the
server sends the notice only to people it concerns.

An open workspace also follows its own event stream
(`src/lib/workspace-event-stream.ts`) for access, files, proposals, runs and
drafts. Writers call `announceOsWorkspaceChange`. Give such a read
`refetchInterval: workspacePollMs(streamOpen, fallbackMs)`, so it polls only
while the stream is down. An idle tab should make no periodic reads: renew
signed links and sessions when they are used, not on a timer.

## The Cap'n Web lane must terminate in the stateless Worker

`/capn` is the default browser transport for OS Chat. It is mounted from
`src/worker.ts` and **touches no Durable Object** — that is a correctness
constraint, not an accident:

**capnweb cannot survive Durable Object WebSocket hibernation.** Its
`newWorkersWebSocketRpcResponse` calls `server.accept()` (the non-hibernatable
path, never `ctx.acceptWebSocket`), hibernation resets exactly the in-memory
import/export tables a session depends on, and upstream issue #36 is still open.
Cloudflare's own recommended topology is browser ↔ Cap'n Web ↔ **stateless
Worker** ↔ native Workers RPC ↔ DO.

So do **not** fold the Cap'n Web session onto the `/collab` socket.
`src/collab/room.ts` and its `collab-room-*.ts` modules use the hibernation API
properly (`state.acceptWebSocket` plus `webSocketMessage`/`Close`/`Error` and
`serializeAttachment`); the lone `server.accept()` (in `collab-room-auth.ts`) is the room-full branch, accepting outside the
hibernation set purely to deliver a close code. Two lanes is the correct
architecture, not legacy.

Other properties worth preserving:

- **Authorization is re-derived per call.** `SessionCore` re-issues `callRpc` to
  apps/api with the caller's forwarded credentials plus the host-asserted tenant.
  A long-lived stub is not ambient authority here.
- **Cookie-only credentials.** `Authorization` is deliberately not forwarded —
  a bearer would let a caller open a session on any tenant's hostname and run it
  in their own org. The one exception is the zero-account local-demo lane
  (loopback + demo project + `TEDIX_LOCAL_DEMO_ENABLED`), where `worker.ts`
  injects the deterministic local bearer and `mountCapnChat({ localDemo })`
  forwards it — there is no tenant whose host-binding a bearer could invert.
- **There is no fallback transport.** A second (SSE) lane would ship the
  identical `RuntimeStreamEvent` payload into the identical projections sink
  over a second reconnect machine. When
  `/capn` cannot establish — a WS-blocking middlebox, a server regression, a
  dev origin with no `/capn` — the connection manager flips
  `RealtimeStatusSnapshot.degraded` after `REALTIME_DEGRADED_AFTER_FAILURES`
  consecutive failures: the shell chip reads "Live updates paused" and
  a chat on this stream accelerates its run-set polling and arms transcript
  polling off that flag. A slower server run-set reconciliation remains active while a
  run is live because child settlement can change delegation state without a
  parent-run frame. The machine keeps retrying on its 30s-ceiling ladder and
  the next successful open clears the signal. Established-conversation
  mutations use their Cap'n capability exclusively; a disconnected lane is
  surfaced as unavailable instead of silently retrying through oRPC. The
  synthetic new-thread send remains an explicit control-plane bootstrap because
  no conversation id exists to bind yet. Do not reintroduce a second event or
  mutation pipeline.
- **Conversation-scoped delivery.** The Cap'n pump follows every active run
  independently (`capnweb/subscription-cap.ts`) plus ONE run-free lane keyed
  `CAPN_CONVERSATION_STREAM_ID` (`capnweb/contract.ts`): it polls
  `kernelRuntime/readConversationEvents` — durable events written with no
  `runId` (`conversation.updated` from rename/pin/archive/auto-title, plus the
  delete tombstone frame the API synthesizes from `kernel_conversations`
  after the ledger purge). Those frames invalidate the generated
  `listConversations` key prefix, updating the mounted sidebar and header.
  Mutations on conversations the client is NOT following still converge
  through the canonical infinite query's visible poll, which backs off from
  15 seconds to two minutes while its data is unchanged. Hidden tabs pause
  query intervals and release realtime subscriptions after pending sends finish.

## Capability lifecycle is a document singleton

`SessionBoundary` composes two independent things, and the second is the one
that gets overlooked:

```
SessionBoundary
  └─ OsCapabilityLifecycleBoundary   <- singleton owner
       └─ BrokerSessionBoundary      <- resume / renewal
```

`OsCapabilityLifecycleBoundary`'s unmount calls `disposeOsCapabilities()`, which
resets **module-level** singletons — `resetRealtimePumps`,
`resetLiveWorkspaceSubscribers`, `resetRealtimeConnections`. Two mounted instances are therefore not independent:
the first to unmount resets the shared realtime connection manager out from under
the second, and every surface still holding a lease goes quiet with no error and
no reconnect.

**Exactly one capability-lifecycle mount per document.** Today that is
`routes/_session.tsx` and `routes/_cli-session.tsx` — two layout routes, never
both live at once. A new tree (a promoted account/launcher surface, a second
shell) must re-parent under the existing boundary or hoist it above both trees;
it must never instantiate a second. If you hoist it, preserve the local-lane
short-circuit: `resolveOsTenant(hostname).kind === "local"` gets ONLY the
capability boundary and deliberately no broker boundary.

A single-boundary test proves nothing here — every existing test mounts one. The
test that catches it mounts two trees together, unmounts one, and asserts the
other's stream survives (`realtimeSubscriptionCount()` unchanged).

Related: `installOsCapabilityPageLifecycle` deliberately ignores a **persisted**
`pagehide`, because that is a bfcache freeze rather than logout and the tree must
keep its leases to resume on `pageshow`. Any new visibility handling must not
dispose on a persisted event.

## WebMCP tool modules

`src/components/*-webmcp-tools.ts` register browser-agent tools via
`useWebMcpTools` (`src/lib/webmcp/`). Read those modules and their tests.
The rules that break silently are these:

- **No module-scope value imports of `@/lib/api`, `@/router`,
  `@/lib/os-query-options`, or `@/lib/query-options/*`.** Defer to execute-time memoized dynamic imports.
  `api.ts` reads `window.location` at module scope and `@/router` drags in
  the route tree — either one breaks node-env suites that import the host
  components, with no error at the import site. `vi.mock` intercepts dynamic
  imports, so tests lose nothing.
- **The one-key-namespace rule above applies to tool writes.** Reads call
  `osApi` directly with no cache writes; a mutating tool invalidates only
  through generated query keys/options — a hand-written key literal in a tool
  module is the same silently-split-domain defect.
- **`execute()` never throws.** Failures return `isError` results; an
  escaping exception is a defect, not error handling.
- **Safety annotations are mandatory.** Reads set `readOnlyHint: true`; writes
  set it false. Reads returning tenant-, user-, or agent-authored content set
  `untrustedContentHint: true`. Hints never replace API authorization.
- **Human decisions stay human.** No accept/decide/approve/settle tools:
  creation lands `proposed`, approvals are surfaced read-only. Do not add a
  deciding tool to an agent scope. The one exception is the Decisions app's
  `respond_decision_card` (`decision-deck-webmcp-tools.ts`): it acts only on
  the card on screen, requires an option already prepared there and
  `confirmedByUser: true`, and submits through the card's own controls, so
  confirmation dialogs still reach the person.
- **OS registers no page tools for the quick chat.** The widget-side
  contract (`apps/widget/src/embed/page-tools.ts`) remains for other
  embedders, but `useAppWebMcpTools` takes no `pageChat` option and there is
  no host registry. Re-adding one needs a per-turn snapshot of the tools a
  page offered, so a chat frame cannot name a tool the page did not.
- **A built-in workspace app registers through `useAppWebMcpTools`**
  (`card-review-webmcp-tools.ts` is the example). Its tools read live state
  through `current()` and call the same callbacks as the app's buttons, so
  the person watches every action; they edit the person's own app data, not
  Work admission, which stays human-only.

## The Worker is hand-written and stays that way

`src/worker.ts` owns tenant resolution, the fail-closed provisioning
gate, the `/collab` WebSocket 101 into `CollabRoom`, the Cap'n Web mount, an
SSE-streaming API proxy, two session brokers, and the widget MCP bridge. It is
tested in workerd (`bun run test:workerd`).

Every response carries `X-Robots-Tag: noindex, nofollow, noarchive`. Documents,
API responses and errors carry `Cache-Control: private, no-store`. Successful
content-hashed JavaScript/CSS build assets allow immutable private browser
caching; the static WebMCP bridge also has a bounded private cache. None of
these exceptions caches tenant data or makes a document publicly cacheable.

`cloudflare.config.ts` owns bindings, routes, assets and the `CollabRoom`
export. `src/worker.ts` hand-declares `OsRouterEnv`, so the app generates no
Worker types.

## UI: app-local Kumo adapters

Import product controls from `@/components/kumo/*`, never raw
`div`/Tailwind replacements and never another app's adapter directory.
Cross-importing is a boundary violation.

Single-symbol alias modules in `src/components/kumo/` (`checkbox.tsx`, `combobox.tsx`, `command-palette.tsx`, `clipboard-text.tsx`, `event-chart.tsx`, `cn.ts`) are the authorised Kumo import path enforced by `bun run lint:kumo` and the one sanctioned exception to the no-re-export rule.

Before adding an adapter or guessing at a Kumo API, read the package rather
than the docs site — `@cloudflare/kumo` ships its own machine-readable
reference:

| Need                                            | Source                                        |
| ----------------------------------------------- | --------------------------------------------- |
| Every component's props, variants, and examples | `@cloudflare/kumo/ai/component-registry.json` |
| Conventions and the semantic token contract     | `bunx @cloudflare/kumo ai`                    |
| What exists at all, by category                 | `bunx @cloudflare/kumo ls` / `doc <Name>`     |
| Copy-in layout blocks                           | `bunx @cloudflare/kumo blocks`                |

Kumo also ships ~40 Base UI primitives under
`@cloudflare/kumo/primitives/*` (`scroll-area`, `drawer`, `toggle-group`,
`navigation-menu`, `context-menu`, `number-field`, `otp-field`, `form`,
`csp-provider`, …). They are the right layer when a product control needs
behavior Kumo's styled components do not expose — check there before building
interaction logic by hand.

The bridge in `packages/design-tokens/src/kumo.css` is a name-matched contract
with no compile-time check: a token Kumo renames silently stops being projected
and the component keeps Cloudflare's default. `bun run lint:kumo`
enforces both directions on every push (inside `lint:repo`); `bunx @cloudflare/kumo migrate` reports the renames Kumo
declares for itself.

### UI design rules

- **Use shared number and date formatters.** Format numbers and dates with
  `apps/os/src/lib/format.ts` or `apps/os/src/lib/time.ts`. Outside these helpers,
  do not call `toLocaleString`, `toLocaleDateString`, `toLocaleTimeString`, or
  `toFixed`, or construct `Intl.NumberFormat` or `Intl.DateTimeFormat` directly.
  `scripts/lint-os.ts` enforces this in `lint:repo`.
- **Keep Dialog mounted.** Pass `open={visible}` and `onOpenChange`; do not
  wrap the root in `visible && …` or a ternary. The adapter needs the mounted
  root to run its exit animation and restore focus. Keep content needed during
  the exit available until the dialog closes.
- **Make hover feedback immediate.** Use `hover:bg-kumo-tint` or another
  semantic hover token without a color transition. Do not use
  `transition-colors`. For a deliberate effect such as fading a newly added
  row's highlight, name the property and respect reduced motion.
- **Use Tedix typography roles.** Prefer the role on the local `Text`
  adapter or the `type-tedix-*` class on custom markup. Choose `body` for
  prose, `control` for inputs and actions, `label` for labels, `caption` for
  supporting detail, `section`/`dialog`/`title` for headings, and `metric` for
  stat values. Replace raw `text-xs`, `text-sm`, `text-base`, and `text-lg`
  when touching legacy typography; choose by meaning. Use sentence case and
  avoid `uppercase` and extra `tracking-*` utilities.
- **Use concentric corners.** When nested borders or rings are at most 8px
  apart, use an outer radius equal to the inner radius plus the inset
  (`rounded-xl p-1` around `rounded-lg` on the default scale).
- **Do not nest `LayerCard`.** Use its own sections, dividers, or a plain
  layout wrapper for content inside a card. Put independent cards beside one
  another.
- **Align icons to the first line.** With text that can wrap, use an
  `items-start` row and give the icon wrapper `flex h-lh shrink-0 items-center`
  so the icon is centered against one line of text.

`bun run lint:kumo` catches direct conditional `Dialog` branches and
`transition-colors` utilities in OS source. Apply the other rules in review.

## New views are apps, never routes

A new view someone sees in OS is a **workspace app** rendered by the generic
app renderer and configured per organization — never a new fixed route and
never a new Board tab. A new kind of view is a runtime-app blueprint, not a
new entry in the product's data layer.

The native Output layer stays small on purpose. `document`, `sheet`, and
`presentation` are the three typed, revisioned kinds; `video` is a rendered
artifact. Tedix OS has no first-party Output editor: Doc, Sheet and Slides
are edited only in their reusable workspace gadgets.

Doc, Sheet, and Slides gadgets are the normal creation, opening and editing
experience. Their typed Outputs own content, revisions, source access and
compare-and-swap writes; gadgets must not store another body. Every way of
opening an output resolves to its gadget: `?workpiece=output:<id>` in a
workspace, `/outputs/<id>`, Resources, chat links and receipts. An output with
no gadget gets its editor attached (`installOutputEditor`) and opens in it
when the person may attach one; otherwise it opens read-only with an action
that attaches its editor. Outputs outside a workspace stay readable at
`/outputs/<id>`. Read views (`OutputContentView`, share pages, exports) are
not editors and stay.

Each gadget runs a bundled, pinned `client.js` built from `src/gadgets/`
(`bun run --cwd apps/os {doc,sheet,slides}:generate`). The build scripts
reject `src/components/` and host-only modules, so a client never depends on
an OS screen component; shared pure logic lives in `src/lib/`. Clients use
host calls for calculation (`sheet.evaluate`), revision-checked saves
(`outputs.patch` sends only what changed; `outputs.changes` fetches only
what someone else changed), exports and drafts. A changed client needs a new
version so existing editors can upgrade. Generation does this for you: when the
client SHA is new, it appends the next version and the SHA to
`packages/api-contract/src/assets/office-editor-client-shas.json`. An editor's
version is the newest one recorded there, so never write a version number by
hand. Commit that file and the generated client. Client checks (`--check`) and
OS builds reject a SHA that is not recorded for the editor's version.

When main changed the same editor, `bun run push` keeps main's generated files,
rebuilds from the merged sources and amends your last commit. A conflict in any
other file is still refused.

## Validation and deployment

Main verify runs the OS type check on affected pushes. Check visual and
interaction changes in the affected screen and viewport. Exercise additional
browser, theme, or viewport configurations when they change the behavior
being verified.

To check your own change as a signed-in person, run
`scripts/check-workspace-view.ts --sign-in` as the test admin or test member. Any run may, within the
[limits for test sign-ins](../../docs/public/live-checks.md#limits-for-test-sign-ins).

When Work changes a page an independent Check will judge, record the
deployed page before your change lands: open it read-only under your agent
session with `apps/os/scripts/check-workspace-view.ts` (see
`docs/public/live-checks.md`), upload each screenshot as a workspace file and
submit it on your Attempt with `--claim-key ui_baseline` and a label naming
the page and the deployed SHA from `/health`. The Check saves these with
`--baselines <work-id>` and compares them with the live page. Keep each
screenshot under 512 KiB.

Managed deployment runs through the guarded workflow in `tedix-hq/tedix-cloud-ops`,
not an app-local deploy command. OS owns the SQLite `CollabRoom`
export: keep it declared with the same storage, since a changed storage is
rejected and a removed or renamed export drops every room. Verify this Worker's live revision and
behavior; another surface's health check is not OS deployment proof.

Current OS conventions: one generated `osQuery` namespace per domain,
loader-prefetched first-paint data, validated URL state, exact-key mutation
reconciliation, lazy route chunks, and OS-owned canonical links.

## Build

`build` produces the SPA and Worker and reports Vite's output sizes.
Keep lazy routes and investigate actual loading regressions.

## Before proposing a framework change

Do not change frontend frameworks merely to follow a release announcement.
Use a measured product need and preserve routing, session, query and UI ownership.
