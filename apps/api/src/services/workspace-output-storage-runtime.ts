import type { WorkspaceOutputRuntime } from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { OsWorkspaceScopeParams } from "@tedix/db/queries/os-workspaces/workspaces";
import { getWorkspaceOutputLocation } from "@tedix/db/queries/workspace-feed/read";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { TenantScope } from "@tedix/db/tenant-scope";
import { env } from "cloudflare:workers";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

export type OutputScope = TenantScope & { outputId: string };

export function getWorkspaceOutputRuntime(): WorkspaceOutputRuntime {
	const store = (
		env as unknown as { WORKSPACE_RUNTIME?: WorkspaceOutputRuntime }
	).WORKSPACE_RUNTIME;
	if (!store) throw new Error("Workspace output runtime is unavailable");
	return store;
}

export async function readWorkspaceOutputLocation(
	db: DbQueryClient,
	organizationId: string,
	outputId: string,
) {
	const index = await getWorkspaceOutputLocation(db, {
		organizationId,
		outputId,
	});
	return index?.workspaceId
		? { organizationId, workspaceId: index.workspaceId }
		: undefined;
}

export async function refreshCommittedOutput(
	store: WorkspaceOutputRuntime,
	scope: OsWorkspaceScopeParams,
	outputId: string,
) {
	try {
		await store.refreshOutputProjection(scope, outputId);
	} catch (error) {
		console.warn("workspace_output_projection_pending", {
			outputId,
			exception: safeExceptionTopology(error),
		});
	}
}
