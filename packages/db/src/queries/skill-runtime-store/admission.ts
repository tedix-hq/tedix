import { and, eq, lt, lte } from "drizzle-orm";
import type { DbClient } from "../../client";
import { skillRunAdmissionDedup } from "../../schema-pg/tables/skills";

export async function claimSkillWorkflowAdmissionFence(
	db: DbClient,
	input: {
		fingerprint: string;
		candidateRunId: string;
		expiresAt: string;
		now: string;
	},
): Promise<{ run_id: string; expires_at: string } | null> {
	const values = {
		fingerprint: input.fingerprint,
		runId: input.candidateRunId,
		expiresAt: input.expiresAt,
		createdAt: input.now,
	};
	const [row] = await db
		.insert(skillRunAdmissionDedup)
		.values(values)
		.onConflictDoUpdate({
			target: skillRunAdmissionDedup.fingerprint,
			set: {
				runId: values.runId,
				expiresAt: values.expiresAt,
				createdAt: values.createdAt,
			},
			setWhere: lte(skillRunAdmissionDedup.expiresAt, input.now),
		})
		.returning({
			run_id: skillRunAdmissionDedup.runId,
			expires_at: skillRunAdmissionDedup.expiresAt,
		});
	return row ?? null;
}

export async function getSkillWorkflowAdmissionFence(
	db: DbClient,
	fingerprint: string,
): Promise<{ run_id: string; expires_at: string } | null> {
	const [row] = await db
		.select({
			run_id: skillRunAdmissionDedup.runId,
			expires_at: skillRunAdmissionDedup.expiresAt,
		})
		.from(skillRunAdmissionDedup)
		.where(eq(skillRunAdmissionDedup.fingerprint, fingerprint))
		.limit(1);
	return row ?? null;
}

export async function pruneSkillWorkflowAdmissionFences(
	db: DbClient,
	retentionCutoff: string,
): Promise<void> {
	await db
		.delete(skillRunAdmissionDedup)
		.where(lt(skillRunAdmissionDedup.expiresAt, retentionCutoff));
}

export async function releaseSkillWorkflowAdmissionFence(
	db: DbClient,
	input: { fingerprint: string; runId: string },
): Promise<void> {
	await db
		.delete(skillRunAdmissionDedup)
		.where(
			and(
				eq(skillRunAdmissionDedup.fingerprint, input.fingerprint),
				eq(skillRunAdmissionDedup.runId, input.runId),
			),
		);
}
