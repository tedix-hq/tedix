import type { DbClient } from "@tedix/db/client";
import * as runtimeStore from "@tedix/db/queries/skill-runtime-store/admission";
import { skillRuntimeDb } from "./db";

export async function claimSkillWorkflowAdmissionFence(
	db: D1Database | DbClient,
	input: {
		fingerprint: string;
		candidateRunId: string;
		expiresAt: string;
		now: string;
	},
): Promise<{ run_id: string; expires_at: string } | null> {
	return runtimeStore.claimSkillWorkflowAdmissionFence(
		skillRuntimeDb(db),
		input,
	);
}

export async function getSkillWorkflowAdmissionFence(
	db: D1Database | DbClient,
	fingerprint: string,
): Promise<{ run_id: string; expires_at: string } | null> {
	return runtimeStore.getSkillWorkflowAdmissionFence(
		skillRuntimeDb(db),
		fingerprint,
	);
}

export async function pruneSkillWorkflowAdmissionFences(
	db: D1Database | DbClient,
	retentionCutoff: string,
): Promise<void> {
	return runtimeStore.pruneSkillWorkflowAdmissionFences(
		skillRuntimeDb(db),
		retentionCutoff,
	);
}

export async function releaseSkillWorkflowAdmissionFence(
	db: D1Database | DbClient,
	input: { fingerprint: string; runId: string },
): Promise<void> {
	return runtimeStore.releaseSkillWorkflowAdmissionFence(
		skillRuntimeDb(db),
		input,
	);
}
