# Master key rotation

`SECRETS_MASTER_KEY` (32 bytes, base64) encrypts four D1 columns via
`packages/db/src/utils/secrets-encryption.ts`, each with its own HKDF derive
function and salt:

| Table                  | Column              | Derive (HKDF info)    | Salt              |
| ---------------------- | ------------------- | --------------------- | ----------------- |
| `organization_secrets` | `encrypted_value`   | `org-secrets`         | `organization_id` |
| `app_secrets`          | `encrypted_value`   | `app-secrets`         | `app_id`          |
| `tedi_secrets`         | `encrypted_value`   | `tedi-secrets`        | `tedi_id`         |
| `app_catalog`          | `scan_auth_headers` | `catalog-app-secrets` | `id`              |

`key_version` on the `*_secrets` tables is a value revision counter, not a key
id; rotation leaves it alone. Other `SECRETS_MASTER_KEY` uses in `apps/api`
(artifact/skill-media URLs, workload grants, CIMD state) sign short-lived
tokens and store nothing, so they need no drain.

## Procedure

1. Generate a key: `openssl rand -base64 32`.
2. Set the secret on every Worker that reads it to `<new>,<old>` (index 0
   encrypts, the rest still decrypt) and deploy. Decrypts try each key in order.
3. Dry run, then apply, with Cloudflare credentials available to the pinned
   project-installed `cf` CLI:

   ```sh
   export SECRETS_MASTER_KEY='<new>,<old>'   # env only, never a CLI argument
   bun scripts/secrets/rotate-master-key.ts --remote
   bun scripts/secrets/rotate-master-key.ts --remote --apply
   ```

   Options: `--database <binding, name or UUID>` (default: first D1 binding in
   `apps/api/wrangler.jsonc`), `--config <wrangler.jsonc>`, `--local`,
   `--limit N` (rows per table). Output is counts per table plus the ids of
   unreadable rows (exit code 2); plaintext and keys are never printed. Writes
   are optimistic per row: a row changed meanwhile is skipped for the next run.

   Remote queries use `cf d1 query` with the UUID resolved from the selected
   config, or an explicit UUID. Missing, ambiguous and placeholder targets
   are rejected before querying. Use the installation's configured file;
   the public example is not a production target. `--local` still uses the
   project-installed Wrangler because pinned cf has no local D1 query endpoint.

4. When every table reports `stale=0`, also complete the rotation and recovery
   check below if the Telegram pilot is active. Set the secret to `<new>` alone
   only after both checks pass. Tests:
   `bun test scripts/secrets/rotate-master-key.test.ts`.

## Owner-local Telegram token (pilot)

An authorized test tedi is designated by setting the same
`TELEGRAM_SECRET_PILOT=<orgId>:<tediId>` on the API, tedi edge, and tedi-runtime
Workers. The master-key script cannot see the tedi's Durable Object row. A
platform admin runs `tedis.runTelegramSecretPilot` with `tediId` and `phase`.
The operator gets the deployed revision, counts and denial codes.

1. **Cutover.** Confirm the Wave 4B5 live proof and the test tenant's
   authorization before setting the designation. Use an isolated test
   deployment where outbound Telegram URLs cannot enter shared telemetry.
   The Bot API takes the token in the URL path, and Cloudflare's automatic
   fetch spans can capture the full URL. Confirm this for both API token
   validation and runtime bot calls. Pause Telegram token changes.
   Expect a brief Telegram outage from activation until migration because
   the runtime immediately reads from the owner-local store. Run `migrate` to
   import the canonical encrypted `tedi_secrets` token. Run `verify` and check a
   Telegram round trip. Run `retire` to recheck recovery, scrub old token fields
   from the channel config, and drop the shared encrypted row. Check that
   `sharedCopyPresent` is false and verify a tenant token write through the
   ordinary secret endpoint and another Telegram round trip.
2. **Rotation and recovery.** With both keys still loaded, run `rotate` and
   require `currentKeyOnly: true`. Then run `verify` and require both
   `currentKeyOnly: true` and `restore.matches: true`. This restores the current
   ciphertext into an empty stand-in using only the primary key and reports
   wrong-owner, stale, and expired denials. Keep the old key until these
   checks and the shared-store drain pass.
3. **Rollback.** Pause token changes. Run `rollback` and require
   `sharedCopyPresent: true`. Remove the designation from all three Workers,
   deploy, and confirm a Telegram round trip before resuming token changes.
   The previous owner-local ciphertext stays with the original object.
   A rebind is blocked while the pilot is active. Recovery from loss of the
   entire object requires the original bot token to be set again through
   the normal secret write.
