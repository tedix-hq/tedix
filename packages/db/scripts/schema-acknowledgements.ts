import type { SchemaDifference } from "./schema-comparison";
import type { SchemaDescription } from "./schema-description";

/* ------------------------------------------------------------------ *
 * ACKNOWLEDGED DIFFERENCES
 *
 * An acknowledgement is NOT a suppression, and that distinction is the whole
 * design of what follows.
 *
 * A suppression says "ignore this table" or "ignore notNull". This says: on
 * these six exact columns, and only for `notNull`, and only in the direction
 * where LIVE IS STRICTER THAN DECLARED, the difference is known, explained,
 * printed on every run, and required to still exist. Everything else about those same columns — type, default, primary-key
 * position — and every other column and table in the database still blocks.
 * Reverse the direction and it blocks loudly.
 *
 * WHAT THESE SIX ARE. `app_adapters`, `mcp_payment_events`,
 * `tedi_email_attachments`, `tedi_email_events`, `tedi_email_messages` and
 * `tedi_email_threads` carry `id text PRIMARY KEY NOT NULL` in production while
 * the reviewed migration chain declares `id text PRIMARY KEY`. The extra NOT
 * NULL was injected by a historical `drizzle-kit push` recreate, whose
 * fingerprint is still visible in live `sqlite_master` (double-quoted table
 * name, old unnamed `FOREIGN KEY (...)` form).
 *
 * They are REAL differences, not noise. In SQLite a TEXT column declared
 * PRIMARY KEY without NOT NULL genuinely admits one NULL row — a long-standing
 * documented deviation from the standard. Live therefore enforces a constraint
 * the chain does not.
 *
 * WHY THEY ARE NOT SIMPLY FIXED. Every ordinary route is closed:
 *   - TypeScript cannot express it. drizzle-kit 1.0.0-rc.4 models a primary-key
 *     column as implicitly not-null and DISCARDS `.notNull()` on it; adding it
 *     yields "No Drizzle schema changes" and leaves `notNull: false` in the
 *     snapshot.
 *   - SQLite has no `ALTER COLUMN`.
 *   - The baseline migration is applied history and must never be edited.
 *   - A hand-written table rebuild cascade-deletes the email child tables,
 *     because D1 ignores `PRAGMA foreign_keys=OFF` in an applied migration.
 *
 * So the choice is between a gate permanently red for a difference in the
 * safe direction, which trains operators to ignore it, and this: a narrow,
 * direction-aware, self-expiring, always-printed acknowledgement.
 * ------------------------------------------------------------------ */

/**
 * One reviewed, named difference the gate will not block on.
 *
 * `declared` and `live` pin the DIRECTION. They are compared exactly against
 * the values of a `column_changed` difference, so an entry covers one direction
 * of one property of one column and nothing else.
 */
export interface AcknowledgedDifference {
	table: string;
	column: string;
	/** The single column property acknowledged. Never widen this to a list. */
	field: "type" | "notNull" | "default" | "primaryKey";
	/** The value the migration chain declares. */
	declared: string;
	/** The value production reports. Must be the STRICTER side. */
	live: string;
	reason: string;
}

const PUSH_RECREATED_PRIMARY_KEY_NOT_NULL =
	"`drizzle-kit push` recreated this table with `id text PRIMARY KEY NOT NULL` " +
	"while the chain declares `id text PRIMARY KEY`. Live is STRICTER: SQLite " +
	"admits one NULL in a TEXT PRIMARY KEY, production does not. Unfixable in " +
	"TypeScript (drizzle-kit rc.4 discards `.notNull()` on a primary key), " +
	"unfixable by ALTER (SQLite has none), and a table rebuild would cascade-delete " +
	"child rows.";

const PUSH_RECREATED_PRIMARY_KEY_TABLES = [
	"app_adapters",
	"mcp_payment_events",
	"tedi_email_attachments",
	"tedi_email_events",
	"tedi_email_messages",
	"tedi_email_threads",
] as const;

export const ACKNOWLEDGED_DIFFERENCES: readonly AcknowledgedDifference[] =
	PUSH_RECREATED_PRIMARY_KEY_TABLES.map((table) => ({
		table,
		column: "id",
		field: "notNull" as const,
		// Direction-aware by construction: declared false, live true. A live side
		// that became LOOSER than the chain renders as `declared true / live
		// false`, matches nothing here, and blocks — that direction is real
		// production risk, not a documented deviation.
		declared: "false",
		live: "true",
		reason: PUSH_RECREATED_PRIMARY_KEY_NOT_NULL,
	}));

export interface PartitionedDifferences {
	/** Differences that must fail the gate. */
	blocking: SchemaDifference[];
	/** Acknowledged entries actually observed this run. */
	acknowledged: AcknowledgedDifference[];
	/**
	 * Acknowledged entries the live schema no longer exhibits. Someone fixed the
	 * difference; the entry has to be deleted, or the list rots into exactly the
	 * blanket suppression it was written not to be.
	 */
	stale: AcknowledgedDifference[];
}

function matchesAcknowledgement(
	difference: SchemaDifference,
	entry: AcknowledgedDifference,
): boolean {
	return (
		difference.kind === "column_changed" &&
		difference.table === entry.table &&
		difference.column === entry.column &&
		difference.field === entry.field &&
		difference.expected === entry.declared &&
		difference.actual === entry.live
	);
}

/**
 * Split a comparison into what blocks, what was acknowledged, and what has gone
 * stale.
 *
 * Pure and total: every input difference lands in exactly one of `blocking` or
 * `acknowledged`, and every acknowledgement lands in `acknowledged` or `stale`.
 */
export function partitionAcknowledgedDifferences(
	differences: readonly SchemaDifference[],
	acknowledgements: readonly AcknowledgedDifference[] = ACKNOWLEDGED_DIFFERENCES,
): PartitionedDifferences {
	const observed = new Set<AcknowledgedDifference>();
	const blocking: SchemaDifference[] = [];
	for (const difference of differences) {
		const entry = acknowledgements.find((candidate) =>
			matchesAcknowledgement(difference, candidate),
		);
		if (entry) observed.add(entry);
		else blocking.push(difference);
	}
	return {
		blocking,
		acknowledged: acknowledgements.filter((entry) => observed.has(entry)),
		stale: acknowledgements.filter((entry) => !observed.has(entry)),
	};
}

function hasColumn(
	description: SchemaDescription,
	table: string,
	column: string,
): boolean {
	return (
		description.tables
			.find((candidate) => candidate.name === table)
			?.columns.some((candidate) => candidate.name === column) ?? false
	);
}

/**
 * The acknowledgements that this comparison can say anything about.
 *
 * An entry only becomes STALE when the column it names exists on BOTH sides and
 * the difference is nevertheless gone — that is what "someone fixed it" looks
 * like. If the column is absent from either description the comparison has
 * already reported a structural difference (`missing_table`/`missing_column`,
 * which blocks), and calling the entry stale on top of that would be noise
 * pointing at the wrong fix.
 */
export function applicableAcknowledgements(
	expected: SchemaDescription,
	actual: SchemaDescription,
	acknowledgements: readonly AcknowledgedDifference[] = ACKNOWLEDGED_DIFFERENCES,
): AcknowledgedDifference[] {
	return acknowledgements.filter(
		(entry) =>
			hasColumn(expected, entry.table, entry.column) &&
			hasColumn(actual, entry.table, entry.column),
	);
}

/** One operator-readable line per acknowledged entry. */
function renderAcknowledgedDifference(entry: AcknowledgedDifference): string {
	return (
		`${entry.table}.${entry.column} ${entry.field}: declared ${entry.declared}, live ${entry.live} ` +
		"(live is STRICTER)"
	);
}

export function renderAcknowledgedDifferences(
	entries: readonly AcknowledgedDifference[],
): string {
	return entries.map(renderAcknowledgedDifference).join("\n");
}
