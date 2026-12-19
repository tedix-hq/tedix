import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { skillRunArtifacts, skillRuns } from "../../schema/cognitive";

export async function getSkillRunArtifactStorageRow(
	db: DbClient,
	runId: string,
	path: string,
) {
	const t = coreTable(db, skillRunArtifacts);
	const [row] = await db
		.select({
			id: t.id,
			size_bytes: t.sizeBytes,
			content_r2_key: t.contentR2Key,
			sha256: t.sha256,
		})
		.from(t)
		.where(and(eq(t.runId, runId), eq(t.path, path)))
		.limit(1);
	return row ?? null;
}

export async function insertSkillRunArtifactOnce(
	db: DbClient,
	input: {
		id: string;
		runId: string;
		path: string;
		mimeType: string;
		sizeBytes: number;
		contentInline: string | null;
		contentR2Key: string | null;
		sha256: string | null;
		attempt: number;
		outcome: string;
	},
): Promise<boolean> {
	const t = coreTable(db, skillRunArtifacts);
	const rows = await db
		.insert(t)
		.values({
			...input,
			outcome: input.outcome as typeof t.$inferSelect.outcome,
		})
		.onConflictDoNothing()
		.returning({ id: t.id });
	return rows.length > 0;
}

export async function listWorkflowCallReceiptStorage(
	db: DbClient,
	organizationId: string,
	runId: string,
	executionEpoch: number,
	after: string,
): Promise<
	Array<{
		path: string;
		content_inline: string | null;
		content_r2_key: string | null;
	}>
> {
	const a = coreTable(db, skillRunArtifacts);
	const r = coreTable(db, skillRuns);
	const pathPattern =
		coreStore(db) === "postgres"
			? sql`${a.path} LIKE ${`epochs/${executionEpoch}/steps/%/calls/%.json`}`
			: sql`${a.path} GLOB ${`epochs/${executionEpoch}/steps/*/calls/*.json`}`;
	return db
		.select({
			path: a.path,
			content_inline: a.contentInline,
			content_r2_key: a.contentR2Key,
		})
		.from(a)
		.innerJoin(r, eq(r.id, a.runId))
		.where(
			and(
				eq(a.runId, runId),
				pathPattern,
				gt(a.path, after),
				eq(r.organizationId, organizationId),
			),
		)
		.orderBy(asc(a.path))
		.limit(200);
}

export async function getRuntimeArtifactInlineContent(
	db: DbClient,
	runId: string,
	path: string,
) {
	const t = coreTable(db, skillRunArtifacts);
	const [row] = await db
		.select({ content_inline: t.contentInline })
		.from(t)
		.where(and(eq(t.runId, runId), eq(t.path, path)))
		.limit(1);
	return row ?? null;
}
