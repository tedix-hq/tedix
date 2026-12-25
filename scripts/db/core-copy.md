# Postgres administration

The core-copy Worker manages Postgres migrations and release locks. Verify
`deployedSha` on `/healthz` and inspect lock state before a release. Keep the
old shared D1 database disconnected. Release rollback uses an earlier compatible
Worker revision against Postgres. Never replay changes into D1.

## Ship release locks

To check whether core-copy can grant release locks, first send `POST /ship-lock/inspect`
with `{"surface":"production-migration"}`. All routes use the existing core-copy
admin bearer token (or `x-tedix-core-copy-token`). Send JSON objects with exactly
the fields below and no query parameters. Keep tokens and holder values out of logs.

| POST path            | JSON body                                     | HTTP 200 response                                                                                                                          |
| -------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `/ship-lock/inspect` | `{"surface":"production-migration"}`          | `{"active":false,"ever_granted":false,"holder":null}` on a fresh install; otherwise current flags and that surface's full holder or `null` |
| `/ship-lock/acquire` | `{"holder":T}` or `{"holder":T,"previous":P}` | `{"ok":true}`                                                                                                                              |
| `/ship-lock/assert`  | `{"holder":T}`                                | `{"ok":true}`                                                                                                                              |
| `/ship-lock/release` | `{"holder":T}`                                | `{"ok":true}`                                                                                                                              |

`T` and `P` stand for complete objects, for example:

```json
{
	"surface": "production-migration",
	"owner_token": "unique-per-acquisition",
	"target_sha": "0123456789abcdef0123456789abcdef01234567",
	"started_at": 1798000000,
	"github_run_id": "123",
	"github_job_id": "456"
}
```

Surface: 1–128 lowercase letters, digits or hyphens, starting with a letter.
Owner: a fresh unique token, 1–128 ASCII letters, digits, underscores or hyphens.
Use a full lowercase commit SHA and a positive safe JSON integer for Unix seconds.
GitHub IDs are both positive decimal strings (up to 20 digits, no leading zero)
or both `null` for a hand deploy. Age never releases a holder.

A normal acquire requires an empty surface; retrying the exact current tuple succeeds.
For takeover, private ops must verify the exact incumbent GitHub run and job and
its `completed` status first. A queued or waiting job is not complete. Pass the
inspected tuple as `previous`, with the same surface and a new owner. A mismatch,
including an empty surface, refuses replacement. A hand deploy cannot be taken
over this way. Assert and release require the entire current tuple.

Only HTTP 200 confirms the requested operation. Malformed input returns 400;
missing/incorrect authorization returns 401, and unavailable service or admin
configuration returns 503. Disabled grants, conflicts and lost ownership return 409. On a lost reply, inspect before proceeding: retry acquire with the same tuple,
and never release a different holder. A transport error is not permission to deploy.
All operations use one statement on writable Postgres, independent of Worker lifetime.

## Restore-uniques migration receipt

An authorized release operator can fetch
`GET /schema/receipts/restore-task-and-catalog-uniques` from
core-copy. It returns the migration name, its reviewed SQL SHA-256, and the
outcome and timestamp recorded in the ledger. A successful `POST /schema` that
applies this migration also returns a `receipt` with the aggregate counts
reported by Postgres. `applyCounts: null` means the export has no counts for
that application. Preserve any original apply receipt and leave absent counts
unknown.

Post the scoped receipt and the original apply response's build or reviewed
SQL digest on the Tedix Work and its independent Check. Reviewers read the
record through their usual Work access.
