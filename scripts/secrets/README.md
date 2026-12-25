# Master key rotation

`SECRETS_MASTER_KEY` (32 bytes, base64) encrypts five core Postgres columns via
`packages/db/src/utils/secrets-encryption.ts`, each with its own HKDF derive
function and salt:

| Table                     | Column                      | Derive (HKDF info)    | Salt              |
| ------------------------- | --------------------------- | --------------------- | ----------------- |
| `organization_secrets`    | `encrypted_value`           | `org-secrets`         | `organization_id` |
| `app_secrets`             | `encrypted_value`           | `app-secrets`         | `app_id`          |
| `tedi_secrets`            | `encrypted_value`           | `tedi-secrets`        | `tedi_id`         |
| `catalog.app_catalog`     | `scan_auth_headers`         | `catalog-app-secrets` | `id`              |
| `provider_event_channels` | `signing_secret_ciphertext` | `org-secrets`         | `organization_id` |

`key_version` on the `*_secrets` tables is a value revision counter, not a key
id; rotation leaves it alone. Other `SECRETS_MASTER_KEY` uses in `apps/api`
(artifact/skill-media URLs, workload grants, CIMD state) sign short-lived
tokens and store nothing, so they need no drain.

## Procedure

1. Generate a key: `openssl rand -base64 32`.
2. Set the secret on every Worker that reads it to `<new>,<old>` (index 0
   encrypts, the rest still decrypt) and deploy. Decrypts try each key in order.
3. Dry run, then apply, against the installation's core Postgres primary:

   ```sh
   # Both come from the environment, never from a CLI argument.
   export SECRETS_MASTER_KEY='<new>,<old>'
   export CORE_DATABASE_URL='<core Postgres connection string>'
   bun scripts/secrets/rotate-master-key.ts
   bun scripts/secrets/rotate-master-key.ts --apply
   ```

   The dry run needs `SELECT` on the five tables and uses read-only
   transactions; `--apply` also needs `UPDATE`. `--limit N` stops after N rows
   per table. The first line names the database host and name. Output is counts
   per table plus the ids of unreadable rows (exit code 2); plaintext, keys and
   the connection string are never printed. Writes are optimistic per row: a
   row changed meanwhile is skipped for the next run.

4. When every table reports `stale=0`, set the secret to `<new>` alone.
   Tests:
   `bun test scripts/secrets/rotate-master-key.test.ts`.
