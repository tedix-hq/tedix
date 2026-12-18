import type { AttentionResult } from "@tedix/api-contract/schemas/work-attention";

export function filterAttentionByProject(
	data: AttentionResult,
	projectId: string | null,
): AttentionResult {
	if (!projectId) return data;

	const projects = data.projects.filter((project) => project.id === projectId);
	const scopes = new Set(
		projects.flatMap((project) =>
			project.objectiveId ? [project.id, project.objectiveId] : [project.id],
		),
	);
	return {
		...data,
		cards: data.cards.filter((card) => card.projectId === projectId),
		projects,
		unattendedObjectives: data.unattendedObjectives?.filter((objective) =>
			scopes.has(objective.id),
		),
		stalls: data.stalls?.filter((stall) => scopes.has(stall.scopeId)),
		cadencePromises: data.cadencePromises?.filter((promise) =>
			scopes.has(promise.scopeId),
		),
	};
}
