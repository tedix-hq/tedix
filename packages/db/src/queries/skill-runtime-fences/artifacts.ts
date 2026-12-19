import { and, eq, inArray, isNull } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { skillRunArtifacts } from "../../schema/cognitive";

export async function getSkillRunArtifactContentAndSha256(
	db: DbClient,
	runId: string,
	path: string,
): Promise<{ content_inline: string | null; sha256: string | null } | null> {
	const t = coreTable(db, skillRunArtifacts);
	const [row] = await db
		.select({ content_inline: t.contentInline, sha256: t.sha256 })
		.from(t)
		.where(and(eq(t.runId, runId), eq(t.path, path)))
		.limit(1);
	return row ?? null;
}

/** Content-address stored bytes once; never overwrite an existing digest. */
export async function backfillSkillRunArtifactSha256(
	db: DbClient,
	input: { runId: string; path: string; content: string; sha256: string },
): Promise<void> {
	const t = coreTable(db, skillRunArtifacts);
	await db
		.update(t)
		.set({ sha256: input.sha256 })
		.where(
			and(
				eq(t.runId, input.runId),
				eq(t.path, input.path),
				eq(t.contentInline, input.content),
				isNull(t.sha256),
			),
		);
}

export async function hasSkillRunSuccessArtifact(
	db: DbClient,
	runId: string,
	path: string,
): Promise<boolean> {
	const t = coreTable(db, skillRunArtifacts);
	const [row] = await db
		.select({ id: t.id })
		.from(t)
		.where(and(eq(t.runId, runId), eq(t.path, path), eq(t.outcome, "success")))
		.limit(1);
	return row != null;
}

export async function listSkillRunSuccessArtifacts(
	db: DbClient,
	runId: string,
	paths: readonly [string, string],
): Promise<Array<{ path: string; content_inline: string | null }>> {
	const t = coreTable(db, skillRunArtifacts);
	return db
		.select({ path: t.path, content_inline: t.contentInline })
		.from(t)
		.where(
			and(
				eq(t.runId, runId),
				inArray(t.path, [paths[0], paths[1]]),
				eq(t.outcome, "success"),
			),
		)
		.limit(paths.length);
}
