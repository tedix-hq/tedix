import { env } from "cloudflare:workers";
import type {
	SkillCollaborationOperation,
	SkillCollaborationQuery,
	WorkspaceSkillCollaborationRuntime,
} from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";

export function workspaceSkillCollaboration<
	K extends SkillCollaborationOperation,
>(query: SkillCollaborationQuery<K> & { operation: K }) {
	const runtime = (
		env as unknown as { WORKSPACE_RUNTIME?: WorkspaceSkillCollaborationRuntime }
	).WORKSPACE_RUNTIME;
	if (!runtime)
		throw new Error("Workspace collaboration runtime is unavailable");
	const { organizationId, workspaceId } = query.params;
	return runtime.workspaceSkillCollaboration<K>(
		{ organizationId, workspaceId },
		query,
	);
}
