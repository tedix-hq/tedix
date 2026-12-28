import type { TenantStoreDb } from "./tenant-store";
import type { OsWorkspaceScopeParams } from "../os-workspaces/workspaces";
import * as resources from "./workspace-resources";

const operations = {
	ensure: resources.ensureOsWorkspaceResource,
	create: resources.createOsWorkspaceResource,
	get: resources.getOsWorkspaceResource,
	find: resources.findOsWorkspaceTenantResource,
	rename: resources.renameOsWorkspaceResource,
	rebind: resources.rebindOsWorkspaceResource,
	remove: resources.removeOsWorkspaceResource,
	restore: resources.restoreOsWorkspaceResource,
	metadata: resources.updateOsWorkspaceResourceMetadata,
};
export type ResourceOperation = keyof typeof operations;
export type ResourceQuery<K extends ResourceOperation = ResourceOperation> = {
	[P in K]: {
		operation: P;
		params: Parameters<(typeof operations)[P]>[1];
	};
}[K];
export type ResourceQueryResult<
	K extends ResourceOperation = ResourceOperation,
> = Awaited<ReturnType<(typeof operations)[K]>>;

export async function executeWorkspaceResourceQuery(
	db: TenantStoreDb,
	scope: OsWorkspaceScopeParams,
	query: ResourceQuery,
): Promise<ResourceQueryResult> {
	if (
		query.params.organizationId !== scope.organizationId ||
		query.params.workspaceId !== scope.workspaceId
	)
		throw new Error("Resource is outside this workspace");
	// `ResourceQuery` pairs each operation with its own params; TypeScript
	// cannot follow that pairing through an indexed call.
	const run = operations[query.operation] as (
		db: TenantStoreDb,
		params: ResourceQuery["params"],
	) => Promise<ResourceQueryResult>;
	return run(db, query.params);
}
