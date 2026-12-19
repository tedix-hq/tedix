import type { WorkMap } from "@tedix/api-contract/schemas/work-map";

function groupBy<T>(rows: T[], keyFor: (row: T) => string | null) {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const key = keyFor(row);
		if (!key) continue;
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	return groups;
}

export function buildWorkMapGraph(map: WorkMap) {
	const epicIds = new Set(map.epics.map((epic) => epic.id));
	const roots = map.epics.filter(
		(epic) => !epic.parentId || !epicIds.has(epic.parentId),
	);
	const projects = new Map(
		map.projects.map((project) => [project.id, project]),
	);
	const objectiveTitles = new Map(
		map.objectives.map((objective) => [objective.id, objective.title]),
	);
	const byPurpose = groupBy(roots, (epic) => {
		const project = epic.projectId ? projects.get(epic.projectId) : undefined;
		const objective = epic.objectiveId ?? project?.objectiveId;
		if (objective && objectiveTitles.get(objective))
			return `objective:${objective}`;
		if (project?.name) return `project:${project.id}`;
		if (objective) return `objective:${objective}`;
		return epic.projectId ? `project:${epic.projectId}` : "none";
	});
	const purposes = Array.from(byPurpose, ([key, epics]) => {
		const [kind, id = ""] = key.split(":");
		const title = objectiveTitles.get(id);
		const name = projects.get(id)?.name;
		const label =
			kind === "objective" && title
				? `Objective: ${title}`
				: kind === "project" && name
					? `Project: ${name}`
					: kind === "none"
						? "No objective or project"
						: null;
		return { key, epics, label };
	});
	const looseItems = map.items.filter(
		(item) => !item.parentId && !epicIds.has(item.id),
	);

	return {
		epicIds,
		rootCount: roots.length,
		itemsByParent: groupBy(map.items, (item) => item.parentId),
		epicsByParent: groupBy(map.epics, (epic) =>
			epic.parentId && epicIds.has(epic.parentId) ? epic.parentId : null,
		),
		purposes,
		looseItemCount: looseItems.length,
		orphans: looseItems.filter((item) =>
			item.signals.some((signal) => signal.kind === "orphan"),
		),
	};
}

export type WorkMapGraph = ReturnType<typeof buildWorkMapGraph>;
