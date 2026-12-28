/**
 * Read Marks — the daily "last read" date for rows that are only ever read.
 *
 * Running a skill writes `skill_usage_events` and bumps `lastUsedAt`, but
 * reading one (a `skills.get`, a tedi prompt injection, a lesson delivery, a
 * policy-pack or Output fetch) leaves no trace — so cleanup tools and the
 * automatic judges treated rows read every day as unused (the 20 Nov 2026
 * "Lane rules" incident; see the looks-unused audit). This table records, at
 * most once per row per UTC day, the last date each row was read. It is a
 * deliberately cheap store: one guarded upsert per row per day, gated by an
 * in-isolate cache so repeat reads cost no write at all.
 *
 * `kind` names the row family: `skill`, `output`, `policy_pack`, `lesson`.
 * `row_id` is the row's primary key in its own table (a memory-fact id for
 * lessons). `last_read_on` is a UTC calendar date (`YYYY-MM-DD`), not a
 * timestamp — daily granularity is the contract; judges compare it against
 * their own windows.
 *
 * Consumer: packages/db/src/queries/read-marks.ts.
 */

export const READ_MARK_KINDS = [
	"skill",
	"output",
	"policy_pack",
	"lesson",
] as const;
export type ReadMarkKind = (typeof READ_MARK_KINDS)[number];
