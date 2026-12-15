import { createCoreStore } from "@tedix/db/core-store/client";
import {
	abortTediMemoryImport,
	importTediMemoryToOwner,
	restoreTediMemoryToShared,
	type TediMemoryOwnerPort,
} from "@tedix/db/queries/tedi-memory-move";
import {
	queryTediMemoryMove,
	type TediMemoryMoveOperation,
} from "@tedix/db/queries/tedi-memory-owner";
import type { WorkspaceEnv } from "./env";

/** Runs in the internal entrypoint, with the shared store and the owner objects. */
export async function moveTediMemory(
	env: WorkspaceEnv,
	organizationId: string,
	action: "import" | "abort" | "restore",
	operatorId: string,
) {
	const config = { namespace: env.WORKSPACE, env };
	const owner = { kind: "organization", organizationId } as const;
	const actor = `operator:${operatorId}`;
	const access = { organizationId, principalId: actor, workspaceIds: [] };
	// The port's types come from the operation; the RPC result is untyped.
	const move = (operation: TediMemoryMoveOperation) =>
		queryTediMemoryMove(config, owner, access, operation) as Promise<never>;
	const port: TediMemoryOwnerPort = {
		state: () => move({ kind: "state" }),
		setState: (state, claim) => move({ kind: "setState", state, claim }),
		page: (afterId) => move({ kind: "page", afterId }),
		clear: (claim) => move({ kind: "clear", claim }),
		put: (rows, claim) => move({ kind: "put", rows, claim }),
		read: (tediId, query) => move({ kind: "read", tediId, query }),
		refusesOtherOrganization: async () => {
			try {
				await queryTediMemoryMove(
					config,
					{ kind: "organization", organizationId: `${organizationId}:other` },
					access,
					{ kind: "state" },
				);
				return false;
			} catch {
				return true;
			}
		},
	};
	const core = await createCoreStore(env);
	try {
		const input = { organizationId, actor, shared: core.db, owner: port };
		switch (action) {
			case "import":
				return await importTediMemoryToOwner(input);
			case "abort":
				return await abortTediMemoryImport(input);
			case "restore":
				return await restoreTediMemoryToShared(input);
		}
	} finally {
		await core.close();
	}
}
