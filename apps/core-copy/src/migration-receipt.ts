import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import {
	DEFERRED_BUNDLED_MIGRATIONS,
	RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION,
} from "./schema-rollout.ts";

type RestoreUniquesCounts = {
	taskDuplicateGroups?: number;
	taskExtraRows?: number;
	taskConflictingGroups?: number;
	catalogDuplicateGroups?: number;
	catalogExtraRows?: number;
	catalogConflictingGroups?: number;
	taskDeletedRows?: number;
	taskRekeyedRows?: number;
};

export function recordRestoreUniquesNotice(
	counts: RestoreUniquesCounts,
	message: string,
) {
	const groups =
		/^mcp_tasks: (\d+) repeated task IDs, (\d+) extra rows, (\d+) conflicting groups; app_catalog: (\d+) repeated slugs, (\d+) extra rows, (\d+) groups with multiple app-backed rows$/.exec(
			message,
		);
	if (groups) {
		const values = groups.slice(1).map(Number);
		if (!values.every(Number.isSafeInteger)) return;
		[
			counts.taskDuplicateGroups,
			counts.taskExtraRows,
			counts.taskConflictingGroups,
			counts.catalogDuplicateGroups,
			counts.catalogExtraRows,
			counts.catalogConflictingGroups,
		] = values;
		return;
	}
	const changes =
		/^mcp_tasks: deleted (\d+) duplicate rows, re-keyed (\d+) live rows owned by another organization, app or user$/.exec(
			message,
		);
	if (changes) {
		const values = changes.slice(1).map(Number);
		if (!values.every(Number.isSafeInteger)) return;
		[counts.taskDeletedRows, counts.taskRekeyedRows] = values;
	}
}

export async function readRestoreUniquesReceipt(
	query: PgQuery,
	applyCounts: RestoreUniquesCounts = {},
) {
	const migration = RESTORE_TASK_AND_CATALOG_UNIQUES_MIGRATION;
	const {
		rows: [entry],
	} = await query(
		"SELECT applied_at FROM core_copy_migrations WHERE name = $1",
		[migration],
	);
	return {
		migration,
		reviewedSqlSha256: DEFERRED_BUNDLED_MIGRATIONS[migration]!.sha256,
		outcome: entry ? "applied" : "not_recorded",
		appliedAt: entry
			? new Date(entry.applied_at as Date | string).toISOString()
			: null,
		applyCounts: entry && Object.keys(applyCounts).length ? applyCounts : null,
	};
}
