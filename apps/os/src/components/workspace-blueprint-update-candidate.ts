import { useQuery } from "@tanstack/react-query";
import type { OsBlueprintUpgradeReport } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { blueprintDetailQueryOptions } from "@/lib/query-options/workspaces";

export type BlueprintUpdateCandidate = { id: string; revision: number };

/**
 * The newer published version of the blueprint this workspace was made from,
 * or null when it is up to date, hand-made, or the owner already chose to
 * stay on this version after looking at that same update.
 */
export function blueprintUpdateCandidate(
	workspace: Pick<
		OsWorkspace,
		"sourceBlueprintRevisionNumber" | "blueprintDecision"
	>,
	current:
		| { id: string; revision: number; publishedAt: string | null }
		| null
		| undefined,
): BlueprintUpdateCandidate | null {
	const pinned = workspace.sourceBlueprintRevisionNumber;
	if (!current || pinned === null || current.publishedAt === null) return null;
	if (current.revision <= pinned) return null;
	const decision = workspace.blueprintDecision;
	if (
		decision?.decision === "stay_pinned" &&
		decision.reviewedRevisionId === current.id
	) {
		return null;
	}
	return { id: current.id, revision: current.revision };
}

const APP_CHANGE: Record<string, string> = {
	added: "New app",
	changed: "Updated app",
	removed: "Removed app (archived, not deleted)",
};

const REQUIREMENT_CHANGE: Record<string, string> = {
	added: "Now needs",
	removed: "No longer needs",
	repinned: "Needs a different version of",
};

/** Plain-language lines for what an update changes. */
export function blueprintUpdateChanges(
	report: Pick<
		OsBlueprintUpgradeReport,
		"gadgetChanges" | "requirementChanges"
	>,
): string[] {
	return [
		...report.gadgetChanges.flatMap((row) =>
			APP_CHANGE[row.change] ? [`${APP_CHANGE[row.change]}: ${row.name}`] : [],
		),
		...report.requirementChanges.flatMap((row) =>
			REQUIREMENT_CHANGE[row.change]
				? [`${REQUIREMENT_CHANGE[row.change]} ${row.subject}`]
				: [],
		),
	];
}

/** The update this workspace's blueprint offers, if any, with the blueprint's name. */
export function useBlueprintUpdate(workspace: OsWorkspace | undefined) {
	const blueprintId = workspace?.sourceBlueprintId ?? null;
	const blueprint = useQuery({
		...blueprintDetailQueryOptions(blueprintId ?? ""),
		// Hand-made workspaces never ask for a blueprint.
		enabled: blueprintId !== null,
		retry: false,
	});
	const candidate =
		workspace && blueprint.data
			? blueprintUpdateCandidate(workspace, blueprint.data.currentRevision)
			: null;
	return candidate && blueprint.data
		? { candidate, blueprintName: blueprint.data.blueprint.name }
		: null;
}
