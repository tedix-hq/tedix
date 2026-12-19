import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Applied history ends here: the newest migration production had applied when
 * the chain was frozen. Migrations at or before it are hash-locked by
 * `migration-integrity.json` and are not re-reviewed for destructive SQL or
 * cascade hazards. Cascade replay still runs the whole chain so later
 * migrations see the real reference graph.
 */
export const APPLIED_BASELINE = "20260928120200_cms-www-alias-claims";

/** Whether `name` (`<timestamp>_<slug>[/migration.sql]`) is applied history. */
export function isAppliedHistory(
	name: string,
	appliedBaseline: string | null = APPLIED_BASELINE,
): boolean {
	return (
		appliedBaseline !== null &&
		name.slice(0, 14) <= appliedBaseline.slice(0, 14)
	);
}

export function assertMigrationOrder(
	files: readonly string[],
	recorded: readonly string[],
): void {
	for (let index = 1; index < recorded.length; index++) {
		if (recorded[index]!.slice(0, 14) <= recorded[index - 1]!.slice(0, 14)) {
			throw new Error(
				`Migration ledger history is out of order: ${recorded[index]} follows ${recorded[index - 1]}. Applied history must never be reordered.`,
			);
		}
	}
	const latest = recorded.at(-1);
	if (!latest) return;
	const known = new Set(recorded);
	const stale = files
		.filter(
			(name) => !known.has(name) && name.slice(0, 14) <= latest.slice(0, 14),
		)
		.sort();
	if (stale.length) {
		throw new Error(
			`${stale.join(", ")}: new migrations must be strictly after ${latest} in ledger history.\nRun: bun run --cwd packages/db migration:restamp ${stale[0]!.split("/")[0]}`,
		);
	}
}

/**
 * Every migration folder keeps its `snapshot.json`. Each snapshot carries `id`
 * + `prevIds`, and `drizzle-kit check` walks them to detect branch collisions;
 * with a hole, the next generated migration records the wrong parent.
 */
export function assertSnapshotPerMigration(
	directory: string,
	files: readonly string[],
): void {
	const expected = files.map((name) =>
		name.replace(/\/migration\.sql$/, "/snapshot.json"),
	);
	const absent = expected.filter(
		(name) => !existsSync(path.join(directory, name)),
	);
	if (absent.length > 0) {
		throw new Error(
			`Every migration keeps its snapshot.json; missing: ${absent.join(", ")}. ` +
				"Commit the snapshot Drizzle Kit generated beside the migration — the " +
				"chain is how branch collisions are detected, and a hole makes the next " +
				"generated migration record the wrong parent.",
		);
	}
}
