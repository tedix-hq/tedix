import { and, eq, inArray, isNull } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillRunArtifacts } from "../../schema-pg/tables/skills";

export async function getSkillRunArtifactContentAndSha256(
	db: DbClient,
	runId: string,
	path: string,
): Promise<{ content_inline: string | null; sha256: string | null } | null> {
	const [row] = await db
		.select({
			content_inline: skillRunArtifacts.contentInline,
			sha256: skillRunArtifacts.sha256,
		})
		.from(skillRunArtifacts)
		.where(
			and(eq(skillRunArtifacts.runId, runId), eq(skillRunArtifacts.path, path)),
		)
		.limit(1);
	return row ?? null;
}

/** Content-address stored bytes once; never overwrite an existing digest. */
export async function backfillSkillRunArtifactSha256(
	db: DbClient,
	input: { runId: string; path: string; content: string; sha256: string },
): Promise<void> {
	await db
		.update(skillRunArtifacts)
		.set({ sha256: input.sha256 })
		.where(
			and(
				eq(skillRunArtifacts.runId, input.runId),
				eq(skillRunArtifacts.path, input.path),
				eq(skillRunArtifacts.contentInline, input.content),
				isNull(skillRunArtifacts.sha256),
			),
		);
}

export async function hasSkillRunSuccessArtifact(
	db: DbClient,
	runId: string,
	path: string,
): Promise<boolean> {
	const [row] = await db
		.select({ id: skillRunArtifacts.id })
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				eq(skillRunArtifacts.path, path),
				eq(skillRunArtifacts.outcome, "success"),
			),
		)
		.limit(1);
	return row != null;
}

export async function listSkillRunSuccessArtifacts(
	db: DbClient,
	runId: string,
	paths: readonly [string, string],
): Promise<Array<{ path: string; content_inline: string | null }>> {
	return db
		.select({
			path: skillRunArtifacts.path,
			content_inline: skillRunArtifacts.contentInline,
		})
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				inArray(skillRunArtifacts.path, [paths[0], paths[1]]),
				eq(skillRunArtifacts.outcome, "success"),
			),
		)
		.limit(paths.length);
}
