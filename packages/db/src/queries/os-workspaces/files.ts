import type { DbQueryClient } from "../../query-client";
import { osWorkspaceResources } from "../../schema-pg/tables/workspaces";
import type { NewOsWorkspaceResourceRow } from "../../schema/os-workspaces";
import type {
	NewOsOutputRow,
	NewOsOutputRevisionRow,
} from "../../tenant-store/outputs-schema";

/** Resource metadata stays in core Postgres; document rows belong to the workspace object. */
export async function confirmOsWorkspaceFile(
	db: DbQueryClient,
	params: {
		resource?: NewOsWorkspaceResourceRow;
		output?: NewOsOutputRow;
		revision?: NewOsOutputRevisionRow;
	},
) {
	if (params.output || params.revision)
		throw new Error(
			"File document writes require the workspace object service",
		);
	if (!params.resource)
		throw new Error("confirmOsWorkspaceFile needs a resource to write");
	await db
		.insert(osWorkspaceResources)
		.values(params.resource)
		.onConflictDoNothing();
}
