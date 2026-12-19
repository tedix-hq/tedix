import {
	RepositoryCandidateDescriptorSchema,
	RepositoryCandidatePublicationRecordSchema,
	type RepositoryCandidateDescriptor,
	type RepositoryCandidatePreparation,
	type RepositoryCandidatePublicationRecord,
	type RepositoryCandidateState,
} from "@tedix/api-contract/schemas/repository-candidate";
import { WorkAttemptRepositorySchema } from "@tedix/api-contract/schemas/work-attempts";
import {
	repositoryCandidateContentDigest,
	repositoryCandidateContentError,
} from "@tedix/api-contract/utils/repository-candidate";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { WorkItem } from "@tedix/db/schema/work-items";
import {
	liveRepositoryCandidateScope,
	recordedRepositoryCandidate,
	RepositoryCandidateError,
} from "./work-repository-draft";

export type CandidatePublicationScope = {
	work: WorkItem;
	attempt: WorkAttempt;
	fence?: {
		executor: { type: "external_agent" | "tedi"; id: string };
		sessionId?: string;
		externalSessionKey?: string;
	};
};

export type CandidatePublicationSelection = {
	expectedBaseRevision: string;
	expectedPosition: { generation: number; revision: number };
	expectedContentDigest: string;
};

export function requireThat(value: unknown, message: string): asserts value {
	if (!value) throw new RepositoryCandidateError(message);
}

export async function repositoryCandidatePreparationDigest(
	payload: Omit<RepositoryCandidatePreparation, "preparationDigest">,
) {
	const bytes = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(JSON.stringify(payload)),
		),
	);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function positionEqual(
	a: { generation: number; revision: number },
	b: { generation: number; revision: number },
) {
	return a.generation === b.generation && a.revision === b.revision;
}

export function repositoryCandidatePublicationRecord(
	attempt: WorkAttempt,
): RepositoryCandidatePublicationRecord | null {
	const value = attempt.metadata.repositoryCandidatePublication;
	if (value === undefined) return null;
	const parsed = RepositoryCandidatePublicationRecordSchema.safeParse(value);
	requireThat(parsed.success, "Recorded publication preparation is invalid");
	return parsed.data;
}

export async function validateRepositoryCandidatePreparation(
	p: RepositoryCandidatePreparation,
	scope: CandidatePublicationScope,
) {
	const parsed = WorkAttemptRepositorySchema.safeParse(
		scope.attempt.metadata.repository,
	);
	const descriptor = RepositoryCandidateDescriptorSchema.safeParse(
		scope.attempt.metadata.repositoryCandidate,
	);
	requireThat(
		parsed.success && descriptor.success,
		"Recorded publication provenance is unavailable",
	);
	const r = parsed.data,
		d = p.descriptor;
	requireThat(
		r.status === "ready" &&
			r.repositoryId === d.repositoryId &&
			r.repositoryName === d.repositoryName &&
			r.baseRevision === p.repositoryBaseRevision &&
			r.attemptId === scope.attempt.id &&
			r.workItemId === scope.work.id &&
			r.admissionId === scope.attempt.admissionId &&
			d.organizationId === scope.work.orgId &&
			scope.attempt.orgId === scope.work.orgId &&
			scope.attempt.workItemId === scope.work.id &&
			d.workItemId === scope.work.id &&
			d.attemptId === scope.attempt.id &&
			d.admissionId === scope.attempt.admissionId &&
			JSON.stringify(descriptor.data) === JSON.stringify(d) &&
			p.remote === r.remote &&
			p.targetRef === `refs/heads/${r.defaultBranch}`,
		"Recorded publication has different repository or Attempt provenance",
	);
	const { preparationDigest, ...payload } = p;
	requireThat(
		(await repositoryCandidatePreparationDigest(payload)) === preparationDigest,
		"Recorded publication preparation digest is invalid",
	);
	return r;
}

export function assertLive(scope: CandidatePublicationScope) {
	liveRepositoryCandidateScope(scope.work, scope.attempt);
	requireThat(
		Date.parse(scope.attempt.expiresAt ?? "") - Date.now() >= 90_000,
		"Candidate publication requires at least 90 seconds of remaining lease",
	);
	return recordedRepositoryCandidate(scope.work, scope.attempt);
}

export function assertSelection(
	p: RepositoryCandidatePreparation,
	input: CandidatePublicationSelection,
) {
	requireThat(
		p.descriptor.baseRevision === input.expectedBaseRevision &&
			p.contentDigest === input.expectedContentDigest &&
			positionEqual(p.position, input.expectedPosition),
		"Sealed candidate selection does not match the prepared publication",
	);
}

export async function validateSealedCandidate(
	state: RepositoryCandidateState,
	descriptor: RepositoryCandidateDescriptor,
	input: CandidatePublicationSelection,
) {
	requireThat(
		state.sealed &&
			state.seal &&
			positionEqual(state.seal.position, input.expectedPosition) &&
			positionEqual(state.snapshot.position, input.expectedPosition) &&
			state.seal.contentDigest === input.expectedContentDigest &&
			state.contentDigest === input.expectedContentDigest &&
			descriptor.baseRevision === input.expectedBaseRevision &&
			state.snapshot.canonical.revisionId === descriptor.baseRevision &&
			!repositoryCandidateContentError(
				state.snapshot.files,
				descriptor.files.map((f) => f.path),
			) &&
			(await repositoryCandidateContentDigest(state.snapshot.files)) ===
				input.expectedContentDigest,
		"Candidate seal, content, position or base changed",
	);
}
