import { announceRunChange } from "../../core-store/work-change";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillRunArtifacts, skillRuns } from "../../schema-pg/tables/skills";

export async function getSkillRunArtifactStorageRow(
	db: DbClient,
	runId: string,
	path: string,
) {
	const [row] = await db
		.select({
			id: skillRunArtifacts.id,
			size_bytes: skillRunArtifacts.sizeBytes,
			content_r2_key: skillRunArtifacts.contentR2Key,
			sha256: skillRunArtifacts.sha256,
		})
		.from(skillRunArtifacts)
		.where(
			and(eq(skillRunArtifacts.runId, runId), eq(skillRunArtifacts.path, path)),
		)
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
	const rows = await db
		.insert(skillRunArtifacts)
		.values({
			...input,
			outcome: input.outcome as typeof skillRunArtifacts.$inferSelect.outcome,
		})
		.onConflictDoNothing()
		.returning({
			id: skillRunArtifacts.id,
			organizationId:
				sql<string>`(SELECT organization_id FROM skill_runs WHERE id = ${input.runId})`.as(
					"run_organization_id",
				),
		});
	announceRunChange(rows[0]?.organizationId);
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
	const pathPattern = sql`${skillRunArtifacts.path} LIKE ${`epochs/${executionEpoch}/steps/%/calls/%.json`}`;
	return db
		.select({
			path: skillRunArtifacts.path,
			content_inline: skillRunArtifacts.contentInline,
			content_r2_key: skillRunArtifacts.contentR2Key,
		})
		.from(skillRunArtifacts)
		.innerJoin(skillRuns, eq(skillRuns.id, skillRunArtifacts.runId))
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				pathPattern,
				gt(skillRunArtifacts.path, after),
				eq(skillRuns.organizationId, organizationId),
			),
		)
		.orderBy(asc(skillRunArtifacts.path))
		.limit(200);
}

export async function getRuntimeArtifactInlineContent(
	db: DbClient,
	runId: string,
	path: string,
) {
	const [row] = await db
		.select({ content_inline: skillRunArtifacts.contentInline })
		.from(skillRunArtifacts)
		.where(
			and(eq(skillRunArtifacts.runId, runId), eq(skillRunArtifacts.path, path)),
		)
		.limit(1);
	return row ?? null;
}
