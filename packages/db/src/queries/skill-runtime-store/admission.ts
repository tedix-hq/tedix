import { and, eq, lt, lte } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { skillRunAdmissionDedup } from "../../schema/cognitive";

export async function claimSkillWorkflowAdmissionFence(
	db: DbClient,
	input: {
		fingerprint: string;
		candidateRunId: string;
		expiresAt: string;
		now: string;
	},
): Promise<{ run_id: string; expires_at: string } | null> {
	const t = coreTable(db, skillRunAdmissionDedup);
	const values = {
		fingerprint: input.fingerprint,
		runId: input.candidateRunId,
		expiresAt: input.expiresAt,
		createdAt: input.now,
	};
	const [row] = await db
		.insert(t)
		.values(values)
		.onConflictDoUpdate({
			target: t.fingerprint,
			set: {
				runId: values.runId,
				expiresAt: values.expiresAt,
				createdAt: values.createdAt,
			},
			setWhere: lte(t.expiresAt, input.now),
		})
		.returning({ run_id: t.runId, expires_at: t.expiresAt });
	return row ?? null;
}

export async function getSkillWorkflowAdmissionFence(
	db: DbClient,
	fingerprint: string,
): Promise<{ run_id: string; expires_at: string } | null> {
	const t = coreTable(db, skillRunAdmissionDedup);
	const [row] = await db
		.select({ run_id: t.runId, expires_at: t.expiresAt })
		.from(t)
		.where(eq(t.fingerprint, fingerprint))
		.limit(1);
	return row ?? null;
}

export async function pruneSkillWorkflowAdmissionFences(
	db: DbClient,
	retentionCutoff: string,
): Promise<void> {
	const t = coreTable(db, skillRunAdmissionDedup);
	await db.delete(t).where(lt(t.expiresAt, retentionCutoff));
}

export async function releaseSkillWorkflowAdmissionFence(
	db: DbClient,
	input: { fingerprint: string; runId: string },
): Promise<void> {
	const t = coreTable(db, skillRunAdmissionDedup);
	await db
		.delete(t)
		.where(and(eq(t.fingerprint, input.fingerprint), eq(t.runId, input.runId)));
}
