import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceRpc } from "./workspace-rpc";
import { personChatsName, type PersonChatsOwner } from "./person-chats";

export function workspaceStub(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
): WorkspaceRpc {
	return tenantStoreStub(env.WORKSPACE, env, scope) as unknown as WorkspaceRpc;
}

export function personChatsStub(
	env: WorkspaceEnv,
	owner: PersonChatsOwner,
): WorkspaceRpc {
	return durableObjectStubByName(
		env.WORKSPACE,
		env,
		personChatsName(owner),
	) as unknown as WorkspaceRpc;
}
