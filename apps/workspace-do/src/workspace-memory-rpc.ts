import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import {
	queryOwnedMemory,
	type MemoryOperation,
	type MemoryQuery,
	type MemoryQueryResult,
} from "@tedix/db/queries/memory-graph/tenant-rpc";
import {
	queryOwnedTediMemory,
	type OrganizationMemoryOwner,
	type TediMemoryQuery,
} from "@tedix/db/queries/tedi-memory-store";
import type { MemoryOwnerAccess } from "@tedix/db/tenant-store/memory-owner";
import type { WorkspaceEnv } from "./env";

export function ownedMemory<K extends MemoryOperation>(
	env: WorkspaceEnv,
	owner: MemoryOwnerScope,
	access: MemoryOwnerAccess,
	query: MemoryQuery<K>,
): Promise<MemoryQueryResult<K>> {
	return queryOwnedMemory(
		{ plane: "do-local-sqlite", namespace: env.WORKSPACE, env },
		owner,
		access,
		query,
	);
}

export function ownedTediMemory(
	env: WorkspaceEnv,
	owner: OrganizationMemoryOwner,
	access: MemoryOwnerAccess,
	tediId: string,
	query: TediMemoryQuery,
): Promise<unknown> {
	return queryOwnedTediMemory(
		{ namespace: env.WORKSPACE, env },
		owner,
		access,
		tediId,
		query,
	);
}

export async function moveTediMemory(
	env: WorkspaceEnv,
	organizationId: string,
	action: "import" | "abort" | "restore",
	operatorId: string,
) {
	if (!operatorId.trim())
		throw new Error("A tedi memory move names its operator");
	if (action === "import" && env.TEDI_MEMORY_OWNER_PILOT !== organizationId)
		throw new Error(
			"This organization is not selected for the tedi memory owner store",
		);
	const { moveTediMemory } = await import("./tedi-memory-move");
	return moveTediMemory(env, organizationId, action, operatorId);
}
