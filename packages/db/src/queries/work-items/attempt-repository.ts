import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type {
	RepositoryCandidateDescriptor,
	RepositoryCandidatePublicationRecord,
} from "@tedix/api-contract/schemas/repository-candidate";
import { type WorkAttemptRepository } from "@tedix/api-contract/schemas/work-attempts";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workAdmissions as d1WorkAdmissions } from "../../schema/work-factory";
import {
	ACTIVE_ATTEMPT_STATES,
	WorkFactoryError,
	type WorkExecutor,
} from "./factory-state";

export async function getWorkAttemptRepositorySource(
	db: DbQueryClient,
	params: { orgId: string; attemptId: string },
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.select({
			id: workAttempts.id,
			workItemId: workAttempts.workItemId,
			admissionId: workAttempts.admissionId,
			metadata: workAttempts.metadata,
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.id, params.attemptId),
			),
		)
		.limit(1);
	return attempt ?? null;
}

/**
 * Persist the secret-free repository receipt under the same live Attempt
 * fence used by heartbeat and evidence writes. Artifacts repository state is
 * provenance only: it never creates, extends, or revives execution authority.
 */
export async function recordWorkAttemptRepository(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		repository: WorkAttemptRepository;
		recordedAt?: string;
	},
): Promise<WorkAttempt> {
	const recordedAt = params.recordedAt ?? new Date().toISOString();
	const workAttempts = coreTable(db, d1WorkAttempts);
	if (
		params.repository.workItemId !== params.workItemId ||
		params.repository.attemptId !== params.attemptId
	) {
		throw new WorkFactoryError(
			"NOT_READY",
			"Repository provenance does not match the authoritative Attempt",
		);
	}
	const [attempt] = await db
		.update(workAttempts)
		.set({
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonWrite(db, workAttempts.metadata, ["repository"], params.repository)}`,
			version: sql`${workAttempts.version} + 1`,
		})
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.admissionId, params.repository.admissionId),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${workAttempts.expiresAt} > ${recordedAt}`,
			),
		)
		.returning();
	if (!attempt) {
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);
	}
	return attempt;
}

export async function getWorkAttemptRepositoryAdmission(
	db: DbQueryClient,
	attempt: WorkAttempt,
) {
	if (
		attempt.executorType !== "human" &&
		attempt.executorType !== "tedi" &&
		attempt.executorType !== "external_agent"
	)
		return undefined;
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const [admission] = await db
		.select()
		.from(workAdmissions)
		.where(
			and(
				eq(workAdmissions.id, attempt.admissionId ?? ""),
				eq(workAdmissions.orgId, attempt.orgId),
				eq(workAdmissions.workItemId, attempt.workItemId),
				eq(workAdmissions.executorType, attempt.executorType),
				eq(workAdmissions.executorId, attempt.executorId),
				eq(workAdmissions.decision, "admitted"),
				attempt.executorSessionId
					? eq(workAdmissions.executorSessionId, attempt.executorSessionId)
					: isNull(workAdmissions.executorSessionId),
				attempt.externalSessionKey
					? eq(workAdmissions.externalSessionKey, attempt.externalSessionKey)
					: isNull(workAdmissions.externalSessionKey),
			),
		)
		.limit(1);
	return admission ?? null;
}

/** Freeze discovery once; authority still comes from the live executor fence. */
export async function recordWorkAttemptRepositoryCandidate(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		descriptor: RepositoryCandidateDescriptor;
	},
): Promise<WorkAttempt> {
	const descriptor = params.descriptor;
	if (
		descriptor.organizationId !== params.orgId ||
		descriptor.workItemId !== params.workItemId ||
		descriptor.attemptId !== params.attemptId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Candidate provenance does not match the Attempt",
		);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.update(workAttempts)
		.set({
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonWrite(db, workAttempts.metadata, ["repositoryCandidate"], descriptor)}`,
			version: sql`${workAttempts.version} + 1`,
		})
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.admissionId, descriptor.admissionId),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${workAttempts.expiresAt} > ${new Date().toISOString()}`,
				sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidate"])} IS NULL`,
				sql`${jsonRead(db, workAttempts.metadata, ["repository", "repositoryId"])} = ${descriptor.repositoryId}`,
			),
		)
		.returning();
	if (!attempt)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			"Attempt is stale or its repository candidate was already initialized",
		);
	return attempt;
}

type CandidatePublicationFence = {
	orgId: string;
	workItemId: string;
	attemptId: string;
	executor: WorkExecutor;
	sessionId?: string;
	externalSessionKey?: string;
};

/** Preparation and the single POST claim are server-reserved, independent of heartbeat versions. */
export async function recordWorkAttemptRepositoryCandidatePublication(
	db: DbQueryClient,
	params: CandidatePublicationFence & {
		record: RepositoryCandidatePublicationRecord;
		at?: string;
	},
): Promise<WorkAttempt | null> {
	const at = params.at ?? new Date().toISOString(),
		d = params.record.preparation.descriptor;
	const workAttempts = coreTable(db, d1WorkAttempts);
	if (
		d.organizationId !== params.orgId ||
		d.workItemId !== params.workItemId ||
		d.attemptId !== params.attemptId ||
		params.record.attemptedAt !== null
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Publication preparation has different provenance",
		);
	const [row] = await db
		.update(workAttempts)
		.set({
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonWrite(db, workAttempts.metadata, ["repositoryCandidatePublication"], params.record)}`,
			version: sql`${workAttempts.version}+1`,
		})
		.where(
			and(
				...candidatePublicationFence(db, params, at),
				eq(workAttempts.admissionId, d.admissionId),
				sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidate", "docKey"])}=${d.docKey}`,
				sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidate", "selectionDigest"])}=${d.selectionDigest}`,
				sql`${jsonRead(db, workAttempts.metadata, ["repository", "repositoryId"])}=${d.repositoryId}`,
				sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidatePublication"])} IS NULL`,
			),
		)
		.returning();
	return row ?? null;
}

export async function claimWorkAttemptRepositoryCandidatePublication(
	db: DbQueryClient,
	params: CandidatePublicationFence & {
		preparationDigest: string;
		at?: string;
	},
): Promise<WorkAttempt | null> {
	const at = params.at ?? new Date().toISOString();
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [row] = await db
		.update(workAttempts)
		.set({
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonWrite(db, workAttempts.metadata, ["repositoryCandidatePublication", "attemptedAt"], at)}`,
			version: sql`${workAttempts.version}+1`,
		})
		.where(
			and(
				...candidatePublicationFence(db, params, at),
				sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidatePublication", "preparation", "preparationDigest"])}=${params.preparationDigest}`,
				sql`${jsonRead(db, workAttempts.metadata, ["repositoryCandidatePublication", "attemptedAt"])} IS NULL`,
			),
		)
		.returning();
	return row ?? null;
}

function candidatePublicationFence(
	db: DbQueryClient,
	params: CandidatePublicationFence,
	at: string,
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return [
		eq(workAttempts.id, params.attemptId),
		eq(workAttempts.orgId, params.orgId),
		eq(workAttempts.workItemId, params.workItemId),
		eq(workAttempts.executorType, params.executor.type),
		eq(workAttempts.executorId, params.executor.id),
		params.sessionId
			? eq(workAttempts.executorSessionId, params.sessionId)
			: isNull(workAttempts.executorSessionId),
		params.externalSessionKey
			? eq(workAttempts.externalSessionKey, params.externalSessionKey)
			: isNull(workAttempts.externalSessionKey),
		inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
		sql`${workAttempts.expiresAt}>${new Date(Date.parse(at) + 90_000).toISOString()}`,
		sql`EXISTS (SELECT 1 FROM work_items w JOIN work_admissions a ON a.id=${workAttempts.admissionId} AND a.work_item_id=w.id AND a.org_id=w.org_id WHERE w.id=${workAttempts.workItemId} AND w.org_id=${workAttempts.orgId} AND w.disposition='accepted' AND w.completed_at IS NULL AND w.cancelled_at IS NULL AND a.decision='admitted' AND a.admission_spec_revision=w.admission_spec_revision)`,
	];
}
