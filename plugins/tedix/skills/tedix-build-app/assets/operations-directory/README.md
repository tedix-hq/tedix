# Operations Directory Starter (`client.tsx` + `server.ts`)

Interactive directory and triage table backed by a read-only Workspace Sheet Output plus durable app-local KV statuses (`ctx.storage.kv`).

## Setup

1. Bind `items` in `resourceGrants` to a Workspace Sheet Output with `outputs.read`.
2. Customize `config.settings.columns` and `config.settings.copy` for your organization's sheet headers and language.
