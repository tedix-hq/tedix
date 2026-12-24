import { CallNotApplied } from "./call-failure";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import type { TenantDataPortDeps } from "./data-port-tenant";

export async function runActor(host: {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "agentTurnId"
		| "conversationId"
		| "core"
		| "organizationId"
		| "workspaceId"
	>;
}) {
	const { actingUserId, conversationId, agentTurnId } = host.deps;
	if (
		!actingUserId ||
		!conversationId ||
		!agentTurnId ||
		!operationAllowed(
			await readWorkspaceRuntimeRole(host.deps.core, host.deps, {
				actorKind: "user",
				actorId: actingUserId,
			}),
			"app.chat",
		)
	)
		throw new CallNotApplied(
			"A person with build access must request this in workspace chat",
		);
	return {
		actor: { type: "user" as const, id: actingUserId },
		sourceSessionKey:
			"workspace:" + host.deps.workspaceId + ":" + conversationId,
		agentTurnId,
	};
}
