import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getScopedOsShareLink } from "@tedix/db/queries/os-shares";
import { executeCoreSkillCollaboration } from "@tedix/db/queries/os-workspaces/skill-collaboration";
import type {
	SkillCollaborationOperation,
	SkillCollaborationQuery,
	SkillCollaborationResult,
} from "@tedix/db/queries/os-workspaces/skill-collaboration-rpc";
import { withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";

interface SkillCollaborationDeps {
	env: WorkspaceEnv;
	ctx: DurableObjectState;
	bindScope(scope: WorkspaceScope): unknown;
	initializeOutputs(scope: WorkspaceScope): Promise<void>;
	writeOutputs: ReturnType<
		typeof createWorkspaceOutputProjection
	>["writeOutputs"];
}

/** Runs skill collaboration queries on core, one at a time with other workspace writes. */
export function createWorkspaceSkillCollaboration(
	deps: SkillCollaborationDeps,
) {
	const { env, ctx } = deps;
	return function workspaceSkillCollaboration<
		K extends SkillCollaborationOperation,
	>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		return withWorkspaceCoreStore<SkillCollaborationResult<K>>(
			env,
			ctx,
			async () => {
				deps.bindScope(scope);
				await deps.initializeOutputs(scope);
				return deps.writeOutputs(async () => {
					const core = coreQueryDb(env);
					const operation = query as SkillCollaborationQuery;
					if (
						operation.operation === "setShareGrants" &&
						operation.grants.length
					) {
						const link = await getScopedOsShareLink(core, operation.params);
						if (
							!link ||
							link.revokedAt ||
							link.disabledAt ||
							link.resourceType !== "gadget" ||
							link.resourceId !== operation.params.gadgetId ||
							link.role !== "use" ||
							link.access !== "anyone_with_link" ||
							link.policyMaxRole === "viewer" ||
							(link.expiresAt && Date.parse(link.expiresAt) <= Date.now())
						)
							throw new Error(
								"Share link is no longer eligible for skill reads",
							);
					}
					return executeCoreSkillCollaboration<K>(core, scope, query);
				});
			},
		);
	};
}
