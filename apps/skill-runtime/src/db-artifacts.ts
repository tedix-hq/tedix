import type { DbClient } from "@tedix/db/client";
import * as runtimeStore from "@tedix/db/queries/skill-runtime-store/artifacts";
import { skillRuntimeDb } from "./db";
import { getSkillRun } from "./db-runs";

export type SkillRunArtifactStorageRow = NonNullable<
	Awaited<ReturnType<typeof runtimeStore.getSkillRunArtifactStorageRow>>
>;

export async function getSkillRunArtifactStorageRow(
	db: D1Database | DbClient,
	runId: string,
	path: string,
): Promise<SkillRunArtifactStorageRow | null> {
	return runtimeStore.getSkillRunArtifactStorageRow(
		skillRuntimeDb(db),
		runId,
		path,
	);
}

export async function insertSkillRunArtifactOnce(
	db: D1Database | DbClient,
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
	return runtimeStore.insertSkillRunArtifactOnce(skillRuntimeDb(db), input);
}

export async function listSkillRunArtifactInlineContent(
	db: D1Database | DbClient,
	runId: string,
	paths: string[],
	bucket?: R2Bucket,
): Promise<Array<{ path: string; content_inline: string | null }>> {
	const rows: Array<{ path: string; content_inline: string | null }> = [];
	for (const path of paths)
		rows.push({
			path,
			content_inline: await getSkillRunArtifactInlineContent(
				db,
				runId,
				path,
				bucket,
			),
		});
	return rows;
}

export async function getSkillRunArtifactInlineContent(
	db: D1Database | DbClient,
	runId: string,
	path: string,
	bucket?: R2Bucket,
): Promise<string | null> {
	const inline = await runtimeStore.getRuntimeArtifactInlineContent(
		skillRuntimeDb(db),
		runId,
		path,
	);
	if (inline?.content_inline != null) return inline.content_inline;
	if (!bucket) return null;
	const { getRunArtifact } = await import("@tedix/db/queries/artifact-reads");
	const run = await getSkillRun(db, runId);
	if (!run) return null;
	const row = await getRunArtifact(
		skillRuntimeDb(db),
		{ organizationId: run.orgId },
		runId,
		path,
	);
	if (!row?.contentR2Key) return null;
	const object = await bucket.get(row.contentR2Key);
	if (!object) throw new Error("SKILL_ARTIFACT_BODY_UNAVAILABLE");
	return object.text();
}

/** Bounded, epoch-scoped scan used before asserting workflow completion. */
export async function listWorkflowCallReceiptStorage(
	db: D1Database | DbClient,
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
	return runtimeStore.listWorkflowCallReceiptStorage(
		skillRuntimeDb(db),
		organizationId,
		runId,
		executionEpoch,
		after,
	);
}
