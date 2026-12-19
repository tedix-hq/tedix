import type { WorkAttemptRepository } from "@tedix/api-contract/schemas/work-attempts";

/**
 * The provenance marker written into a Work Attempt repository's description.
 * Reads verify it again at use time so a persisted name can never reach a
 * repository some other principal renamed or recreated.
 */
export function workAttemptRepositoryDescriptionPrefix(params: {
	workItemId: string;
	attemptId: string;
	admissionId: string;
}): string {
	return `tedix-work:${params.workItemId};attempt:${params.attemptId};admission:${params.admissionId}`;
}

export function matchesRepositoryReceipt(
	info: { id: string; name: string; description?: string | null },
	repository: WorkAttemptRepository,
): boolean {
	const prefix = workAttemptRepositoryDescriptionPrefix(repository);
	const description =
		repository.mode === "fork"
			? `${prefix};source:${repository.sourceRepositoryName};ref:${encodeURIComponent(repository.sourceRef!)};base:${repository.baseRevision}`
			: prefix;
	return (
		info.id === repository.repositoryId &&
		info.name === repository.repositoryName &&
		info.description === description
	);
}
