/** Index reads and the pointer update of the one-time Output body sweep (Work 828f24dc). */
import { and, asc, count, countDistinct, eq, or, sql } from "drizzle-orm";

import type { DbQueryClient } from "../../query-client";
import { workspaceOutputIndex } from "../../schema-pg/core";

/** One file as the index knows it; a moved file can have rows in two workspaces. */
export interface SweepFile {
	organizationId: string;
	workspaceId: string;
	outputId: string;
}

export type SweepIndexRow = Awaited<
	ReturnType<typeof listSweepIndexRows>
>[number];

/** Files from `from` (inclusive), ordered so one workspace's files stay together. */
export async function listSweepFiles(
	db: DbQueryClient,
	params: {
		from?: Pick<SweepFile, "workspaceId" | "outputId">;
		limit: number;
	},
): Promise<SweepFile[]> {
	const i = workspaceOutputIndex;
	return db
		.selectDistinct({
			workspaceId: i.workspaceId,
			outputId: i.outputId,
			organizationId: i.organizationId,
		})
		.from(i)
		.where(
			params.from
				? sql`(${i.workspaceId}, ${i.outputId}) >= (${params.from.workspaceId}, ${params.from.outputId})`
				: undefined,
		)
		.orderBy(asc(i.workspaceId), asc(i.outputId), asc(i.organizationId))
		.limit(params.limit);
}

export async function listSweepIndexRows(
	db: DbQueryClient,
	files: readonly SweepFile[],
) {
	const i = workspaceOutputIndex;
	if (!files.length) return [];
	return db
		.select({
			id: i.id,
			organizationId: i.organizationId,
			workspaceId: i.workspaceId,
			outputId: i.outputId,
			revision: i.revision,
			revisionId: i.revisionId,
			isCurrent: i.isCurrent,
			contentSha256: i.contentSha256,
		})
		.from(i)
		.where(
			// bound-params: callers pass one page of files.
			or(
				...files.map((file) =>
					and(
						eq(i.workspaceId, file.workspaceId),
						eq(i.outputId, file.outputId),
						eq(i.organizationId, file.organizationId),
					),
				),
			),
		);
}

export async function countSweepIndex(db: DbQueryClient) {
	const i = workspaceOutputIndex;
	const [row] = await db
		.select({
			revisions: count().as("revisions"),
			files: countDistinct(i.outputId).as("files"),
		})
		.from(i);
	return { revisions: row?.revisions ?? 0, files: row?.files ?? 0 };
}

/** Point one index row at the body its workspace stores now. */
export async function readdressSweepIndexRow(
	db: DbQueryClient,
	row: SweepIndexRow,
	body: { bodyR2Key: string; contentSha256: string; contentBytes: number },
): Promise<void> {
	const i = workspaceOutputIndex;
	await db
		.update(i)
		.set({
			bodyR2Key: body.bodyR2Key,
			contentSha256: body.contentSha256,
			contentBytes: body.contentBytes,
		})
		.where(
			and(
				eq(i.id, row.id),
				eq(i.organizationId, row.organizationId),
				eq(i.revisionId, row.revisionId),
				sql`${i.contentSha256} IS NOT DISTINCT FROM ${row.contentSha256}`,
			),
		);
}
