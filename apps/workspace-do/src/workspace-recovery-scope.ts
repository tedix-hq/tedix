import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { WorkspaceScope } from "./env";

export type WorkspaceRecoveryPhase = "prepare" | "restore" | "verify";
/** Internal follow-up to restore: resets the object in its own call. */
export type WorkspaceRecoveryDrillPhase = WorkspaceRecoveryPhase | "restart";

export async function workspaceRecoveryScope(
	organizationId: string,
	agentId: string,
	drillId: string,
): Promise<WorkspaceScope> {
	const hash = await sha256Hex(
		JSON.stringify(["workspace-recovery-v1", organizationId, agentId, drillId]),
	);
	return {
		organizationId,
		workspaceId: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
	};
}
