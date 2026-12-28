import { env } from "cloudflare:workers";
import type {
	SkillCollaborationOperation,
	SkillCollaborationQuery,
} from "@tedix/db/queries/os-workspaces/skill-collaboration-rpc";
import { workspaceRuntime } from "./workspace-runtime";

export function workspaceSkillCollaboration<
	K extends SkillCollaborationOperation,
>(query: SkillCollaborationQuery<K> & { operation: K }) {
	const runtime = workspaceRuntime(env);
	if (!runtime)
		throw new Error("Workspace collaboration runtime is unavailable");
	const { organizationId, workspaceId } = query.params;
	return runtime.workspaceSkillCollaboration<K>(
		{ organizationId, workspaceId },
		query,
	);
}
