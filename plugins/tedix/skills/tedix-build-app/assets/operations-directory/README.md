# Operations Directory Starter (`client.tsx` + `server.ts`)

Interactive directory and triage queue backed by a read-only Workspace Sheet Output plus durable app-local KV statuses (`ctx.storage.kv`).

## Instant first paint

`client.tsx` reads `context` and calls `tedix.call("outputs.read", { slot })` directly in the browser so sheet rows render immediately (defaulting row status to `"open"`), while concurrently calling `tedix.call("app.call", { method: "getStatuses", args: [] })` to overlay shared KV statuses as soon as the server facet responds. Initial table paint never waits on server warm-up or a duplicate server-side `outputsRead`.

## Server methods (`server.ts`)

- `getStatuses()`: returns the validated `{ [id]: status }` map from `ctx.storage.kv` with no `outputsRead` round-trip.
- `setStatus(id, nextStatus)`: validates `id` and `nextStatus` (`open`, `in_progress`, `done`) and persists the updated status map in app-local KV.
- `listItems()`: backwards-compatible combined sheet + KV reader for callers or operations that read items from the server.

## Setup and checks

1. Bind `items` in `resourceGrants` to a Workspace Sheet Output (`providerId: "tedix"`, `resourceType: "output"`, `operations: ["outputs.read"]`).
2. Customize `config.settings.locale`, `config.settings.columns` and `config.settings.copy` for the organization's sheet headers and language. Keep tenant wording and column names in `config.settings`, never in source code.
3. Verify first paint, status filter tabs, search, status updates, reload, empty sheet state, and error handling in light and dark mode at 375px and desktop widths. The source sheet remains unchanged; KV statuses are shared across users of this app (preview uses separate storage).
