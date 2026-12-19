import type { SkillCollaborationTableParity } from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import type { WorkspaceEnv, WorkspaceScope } from "./env";

export type SkillCollaborationMoveAction = "parity" | "import" | "restore";

export interface SkillCollaborationMoveReport extends WorkspaceScope {
	authority: "core" | "owner" | "restored";
	parity: boolean;
	tables: SkillCollaborationTableParity[];
}

export type SkillCollaborationWorkspaceParity =
	| ({ status: "compared" } & SkillCollaborationMoveReport)
	| (WorkspaceScope & {
			status: "workspace_missing" | "row_limit_exceeded" | "unavailable";
	  });

/** The pilot names one `organization/workspace`, or one organization for all its workspaces. */
export function skillCollaborationPilotSelected(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
): boolean {
	const pilot = env.WORKSPACE_SKILL_COLLABORATION_PILOT;
	return (
		pilot === scope.organizationId ||
		pilot === `${scope.organizationId}/${scope.workspaceId}`
	);
}

export function skillCollaborationMoveReport(
	scope: WorkspaceScope,
	authority: SkillCollaborationMoveReport["authority"],
	tables: SkillCollaborationTableParity[],
): SkillCollaborationMoveReport {
	return {
		...scope,
		authority,
		parity: tables.every((table) => table.match),
		tables,
	};
}
