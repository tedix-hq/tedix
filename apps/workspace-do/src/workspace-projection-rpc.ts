import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceRpc } from "./workspace-rpc";
import { workspaceStub } from "./workspace-service-stubs";

function matchesPilot(pilot: string | undefined, scope: WorkspaceScope) {
	return pilot === JSON.stringify([scope.organizationId, scope.workspaceId]);
}

export function syncFeedOwnerStore(env: WorkspaceEnv, scope: WorkspaceScope) {
	if (!matchesPilot(env.WORKSPACE_FEED_PILOT, scope))
		return "disabled" as const;
	return workspaceStub(env, scope).syncFeedOwnerStore(scope);
}

export function syncCalendarOwnerStore(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
) {
	if (!matchesPilot(env.WORKSPACE_CALENDAR_PILOT, scope))
		return "disabled" as const;
	return workspaceStub(env, scope).syncCalendarOwnerStore(scope);
}

export function readKernelConversationProjection(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
	input: Parameters<WorkspaceRpc["readKernelConversationProjection"]>[1],
) {
	if (!matchesPilot(env.WORKSPACE_CONVERSATION_PILOT, scope))
		return "disabled" as const;
	return workspaceStub(env, scope).readKernelConversationProjection(
		scope,
		input,
	);
}
