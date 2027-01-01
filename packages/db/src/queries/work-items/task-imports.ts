/**
 * Tasks brought in from another tool or a list. Every task of one import
 * carries the import's id in its provenance, and its source key keeps the
 * same row from being added a second time.
 */
import { TASK_IMPORT_UNDO_BATCH } from "@tedix/api-contract/schemas/work-item-import";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	isNotNull,
	isNull,
	ne,
	notExists,
	sql,
} from "drizzle-orm";
import { anyIds } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import {
	projects,
	workAttempts,
	workCases,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";

import { archiveProject } from "../projects/crud";
import { listProjectDependents } from "../project-dependents";

const importId = sql<string>`(${workItems.provenance} ->> 'importId')`;
const RECENT_DAYS = 30;

export async function hasOpenImportGroups(
	db: DbQueryClient,
	p: { orgId: string; projectId: string; groupIds: ReadonlySet<string> },
) {
	const groups = await db
		.select({ id: workCases.id })
		.from(workCases)
		.where(
			and(
				eq(workCases.orgId, p.orgId),
				eq(workCases.projectId, p.projectId),
				ne(workCases.stage, "closed"),
				anyIds(workCases.id, [...p.groupIds]),
			),
		);
	return groups.length === p.groupIds.size;
}

/** Nobody has worked on it: an undo loses nothing but the task itself. */
const untouched = sql<boolean>`(
	${workItems.disposition} IN ('proposed', 'accepted')
	AND ${workItems.handedInAt} IS NULL
	AND NOT EXISTS (SELECT 1 FROM ${workAttempts} attempt
		WHERE attempt.org_id = ${workItems.orgId} AND attempt.work_item_id = ${workItems.id})
	AND NOT EXISTS (SELECT 1 FROM ${workItemComments} remark
		WHERE remark.org_id = ${workItems.orgId} AND remark.work_item_id = ${workItems.id}
			AND remark.author_type NOT IN ('system', 'imported'))
)`;

/** Which source keys the organization already holds, with their task. */
export async function findTasksBySourceKeys(
	db: DbQueryClient,
	orgId: string,
	sourceKeys: readonly string[],
): Promise<
	Map<string, { id: string; importId: string | null; projectId: string | null }>
> {
	const rows = await db
		.select({
			id: workItems.id,
			sourceKey: workItems.sourceIntentId,
			projectId: workItems.projectId,
			importId: sql<string | null>`${importId}`.as("import_id"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				anyIds(workItems.sourceIntentId, sourceKeys),
			),
		);
	return new Map(
		rows.flatMap(({ sourceKey, ...row }) =>
			sourceKey ? [[sourceKey, row] as const] : [],
		),
	);
}

/** The newest imports: one person's or agent's, or the whole organization's. */
export async function listTaskImports(
	db: DbQueryClient,
	params: { orgId: string; importedBy?: string; limit: number },
) {
	const since = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString();
	const createdAt = sql<string>`min(${workItems.createdAt})`;
	const rows = await db
		.select({
			importId: importId.as("import_id"),
			name: sql<
				string | null
			>`min(${workItems.provenance} ->> 'importName')`.as("import_name"),
			createdAt: createdAt.as("first_created_at"),
			total:
				sql<unknown>`count(*) FILTER (WHERE ${workItems.disposition} <> 'cancelled')`.as(
					"total",
				),
			open: sql<unknown>`count(*) FILTER (WHERE ${untouched})`.as("open"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				isNotNull(importId),
				gt(workItems.createdAt, since),
				params.importedBy
					? sql`${workItems.provenance} ->> 'importedBy' = ${params.importedBy}`
					: undefined,
			),
		)
		.groupBy(importId)
		.having(
			sql`count(*) FILTER (WHERE ${workItems.disposition} <> 'cancelled') > 0`,
		)
		.orderBy(desc(createdAt))
		.limit(params.limit);
	return rows.map((row) => ({
		importId: row.importId,
		name: row.name ?? "Tasks",
		createdAt: row.createdAt,
		total: Number(row.total),
		open: Number(row.open),
	}));
}

/** The tasks an undo takes back next, and how many it leaves alone. */
export async function readTaskImport(
	db: DbQueryClient,
	params: { orgId: string; importId: string; proposedOnly: boolean },
) {
	const open = params.proposedOnly
		? sql`(${workItems.disposition} = 'proposed' AND ${untouched})`
		: untouched;
	const scope = and(
		eq(workItems.orgId, params.orgId),
		sql`${importId} = ${params.importId}`,
	);
	const [tasks, [counts]] = await Promise.all([
		db
			.select({ id: workItems.id, version: workItems.version })
			.from(workItems)
			.where(and(scope, open))
			.orderBy(asc(workItems.id))
			.limit(TASK_IMPORT_UNDO_BATCH),
		db
			.select({
				open: sql<unknown>`count(*) FILTER (WHERE ${open})`.as("open"),
				kept: sql<unknown>`count(*) FILTER (WHERE ${workItems.disposition} <> 'cancelled' AND NOT ${open})`.as(
					"kept",
				),
			})
			.from(workItems)
			.where(scope),
	]);
	return {
		tasks,
		open: Number(counts?.open ?? 0),
		kept: Number(counts?.kept ?? 0),
	};
}

/** Keep any other project work, including completed or cancelled work. */
export async function archiveEmptyTaskImportProject(
	db: DbQueryClient,
	params: { orgId: string; projectId: string; importId: string },
) {
	const { orgId, projectId } = params;
	const scope = eq(workItems.orgId, orgId);
	const takenBack = sql`(${workItems.provenance} ->> 'source' = 'task-import'
		AND ${importId} = ${params.importId}
		AND ${workItems.disposition} = 'cancelled'
		AND ${workItems.sourceIntentId} IS NULL)`;
	const dependents = await listProjectDependents(db, orgId, projectId);
	if (dependents.length) return undefined;

	return archiveProject(
		db,
		{ orgId, id: projectId },
		new Date().toISOString(),
		and(
			ne(projects.status, "archived"),
			exists(
				db
					.select({ id: workItems.id })
					.from(workItems)
					.where(and(scope, takenBack)),
			),
			notExists(
				db
					.select({ id: workItems.id })
					.from(workItems)
					.where(
						and(
							scope,
							eq(workItems.projectId, projectId),
							sql`${takenBack} IS NOT TRUE`,
						),
					),
			),
		),
	);
}

/** After an undo the same list can be brought in again. */
export async function releaseImportedTaskKeys(
	db: DbQueryClient,
	params: { orgId: string; ids: readonly string[] },
): Promise<void> {
	if (!params.ids.length) return;
	await db
		.update(workItems)
		.set({
			sourceIntentId: null,
		})
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				anyIds(workItems.id, params.ids),
				eq(workItems.disposition, "cancelled"),
				isNull(workItems.completedAt),
			),
		);
}
