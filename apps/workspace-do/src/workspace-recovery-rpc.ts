import type { WorkspaceEnv } from "./env";
import {
	workspaceRecoveryScope,
	type WorkspaceRecoveryPhase,
} from "./workspace-recovery-scope";
import { workspaceStub } from "./workspace-service-stubs";

export async function rehearseStorageRecovery(
	env: WorkspaceEnv,
	organizationId: string,
	agentId: string,
	drillId: string,
	phase: WorkspaceRecoveryPhase,
) {
	const scope = await workspaceRecoveryScope(organizationId, agentId, drillId);
	const stub = workspaceStub(env, scope);
	const result = await stub.rehearseStorageRecovery(
		scope,
		phase,
		agentId,
		drillId,
	);
	if (result.state === "restarting") {
		try {
			await stub.rehearseStorageRecovery(scope, "restart", agentId, drillId);
		} catch {
			// ctx.abort() disconnects the RPC; the verify phase is the proof.
		}
	}
	return result;
}
