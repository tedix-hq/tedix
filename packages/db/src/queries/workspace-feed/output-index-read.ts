import { and, desc, eq, inArray } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkspaceOutputIndexRow,
	workspaceOutputIndex as d1WorkspaceOutputIndex,
} from "../../schema/workspace-feed";

/**
 * Current sheet rows from `workspace_output_index` for already-authorized
 * workspaces, pipelined in one `db.batch` so org-level readers (such as the
 * Decision Deck) never wake cold WorkspaceDO objects.
 */
export async function listWorkspaceOutputIndexSheets(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceIds: readonly string[];
	},
	limitPerWorkspace = 200,
): Promise<
	Map<string, { items: WorkspaceOutputIndexRow[]; truncated: boolean }>
> {
	const uniqueIds = [...new Set(params.workspaceIds)];
	const result = new Map<
		string,
		{ items: WorkspaceOutputIndexRow[]; truncated: boolean }
	>();
	if (uniqueIds.length === 0) return result;
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const perWorkspace = Math.min(Math.max(limitPerWorkspace, 1), 500);
	const buildQuery = (workspaceId: string) =>
		db
			.select()
			.from(workspaceOutputIndex)
			.where(
				and(
					eq(workspaceOutputIndex.organizationId, params.organizationId),
					eq(workspaceOutputIndex.workspaceId, workspaceId),
					eq(workspaceOutputIndex.isCurrent, 1),
					eq(workspaceOutputIndex.outputKind, "sheet"),
				),
			)
			.orderBy(
				desc(workspaceOutputIndex.updatedAt),
				desc(workspaceOutputIndex.outputId),
			)
			.limit(perWorkspace + 1);
	const batches: WorkspaceOutputIndexRow[][] =
		uniqueIds.length === 1
			? [await buildQuery(uniqueIds[0]!)]
			: ((await db.batch(
					uniqueIds.map(buildQuery) as [
						ReturnType<typeof buildQuery>,
						...ReturnType<typeof buildQuery>[],
					],
				)) as WorkspaceOutputIndexRow[][]);
	for (let i = 0; i < uniqueIds.length; i++) {
		const rows = batches[i] ?? [];
		result.set(uniqueIds[i]!, {
			items: rows.slice(0, perWorkspace),
			truncated: rows.length > perWorkspace,
		});
	}
	return result;
}

/** Metadata only: retired projections still locate deleted object-owned IDs. */
export async function getWorkspaceOutputLocation(
	db: DbQueryClient,
	params: { organizationId: string; outputId: string },
) {
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const [index] = await db
		.select({ workspaceId: workspaceOutputIndex.workspaceId })
		.from(workspaceOutputIndex)
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, params.organizationId),
				eq(workspaceOutputIndex.outputId, params.outputId),
			),
		)
		.orderBy(
			desc(workspaceOutputIndex.isCurrent),
			desc(workspaceOutputIndex.revision),
		)
		.limit(1);
	return index;
}

export async function getWorkspaceOutputIndexCurrent(
	db: DbQueryClient,
	params: { organizationId: string; outputId: string },
): Promise<WorkspaceOutputIndexRow | undefined> {
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const [row] = await db
		.select()
		.from(workspaceOutputIndex)
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, params.organizationId),
				eq(workspaceOutputIndex.outputId, params.outputId),
				eq(workspaceOutputIndex.isCurrent, 1),
			),
		)
		.limit(1);
	return row;
}

export async function getWorkspaceOutputIndexRevision(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<WorkspaceOutputIndexRow | undefined> {
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const [row] = await db
		.select()
		.from(workspaceOutputIndex)
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, params.organizationId),
				eq(workspaceOutputIndex.revisionId, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

export async function listWorkspaceOutputIndexRevisionAccess(
	db: DbQueryClient,
	params: { organizationId: string; revisionIds: readonly string[] },
) {
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const statements = [];
	for (let offset = 0; offset < params.revisionIds.length; offset += 50) {
		statements.push(
			db
				.select({
					id: workspaceOutputIndex.revisionId,
					organizationId: workspaceOutputIndex.organizationId,
					workspaceId: workspaceOutputIndex.workspaceId,
					outputId: workspaceOutputIndex.outputId,
					skillRunId: workspaceOutputIndex.skillRunId,
					accessEnvelope: workspaceOutputIndex.accessEnvelope,
				})
				.from(workspaceOutputIndex)
				.where(
					and(
						eq(workspaceOutputIndex.organizationId, params.organizationId),
						inArray(
							workspaceOutputIndex.revisionId,
							params.revisionIds.slice(offset, offset + 50),
						),
					),
				),
		);
	}
	const [first, ...rest] = statements;
	if (!first) return [];
	return rest.length ? (await db.batch([first, ...rest])).flat() : await first;
}

/**
 * One workspace's current index rows in library order (newest change first,
 * then output id). Pilot parity compares these with the owner store.
 */
export async function listWorkspaceOutputIndexCurrent(
	db: DbQueryClient,
	params: { organizationId: string; workspaceId: string; limit?: number },
): Promise<WorkspaceOutputIndexRow[]> {
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	return db
		.select()
		.from(workspaceOutputIndex)
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, params.organizationId),
				eq(workspaceOutputIndex.workspaceId, params.workspaceId),
				eq(workspaceOutputIndex.isCurrent, 1),
			),
		)
		.orderBy(
			desc(workspaceOutputIndex.updatedAt),
			desc(workspaceOutputIndex.outputId),
		)
		.limit(Math.min(Math.max(params.limit ?? 500, 1), 1_000));
}
