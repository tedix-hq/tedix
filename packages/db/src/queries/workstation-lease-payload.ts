import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import type { WorkstationLeaseRow } from "../schema/workstations";
import { auditDeliveryBindings } from "./audit-delivery-context";
import { organizationStoreRuntime } from "./durable-sqlite/organization-interaction-rpc";
import type { WorkstationLeasePayloadStore } from "./durable-sqlite/organization-machine-rpc";

function leaseBindings(db: DbQueryClient) {
	return auditDeliveryBindings(db) as
		| {
				API_SERVICE?: WorkstationLeasePayloadStore;
				WORKSPACE_RUNTIME?: WorkstationLeasePayloadStore;
		  }
		| undefined;
}

/** Where a new lease body goes; undefined keeps it in the shared row. */
export function leasePayloadStore(db: DbQueryClient, orgId: string) {
	const env = leaseBindings(db);
	return (
		(env &&
			organizationStoreRuntime<WorkstationLeasePayloadStore>(env, orgId)) ??
		env?.API_SERVICE
	);
}

export async function resolveLeaseBody(db: DbClient, row: WorkstationLeaseRow) {
	if (!row.payloadRevision) return row;
	// The revision proves the body is in the organization's store.
	const env = leaseBindings(db);
	const store = env?.API_SERVICE ?? env?.WORKSPACE_RUNTIME;
	if (!row.orgId || !store)
		throw new Error("Missing workstation lease payload store");
	const body = await store.readWorkstationLeaseRefs({
		orgId: row.orgId,
		leaseId: row.id,
		revision: row.payloadRevision,
	});
	return {
		...row,
		approvalIds: body.approvalIds,
		artifactRefs: body.artifactRefs,
		capabilities: body.capabilities,
		adapters: body.adapters,
		metadata: { ...body.metadata, ...row.metadata },
	};
}

/** Fields used without opening a lease bundle: dispatch readiness, Home trace
 * linkage, and the release receipt written with the terminal status. */
export function sharedLeaseMetadata(metadata: WorkstationLeaseRow["metadata"]) {
	return Object.fromEntries(
		Object.entries(metadata).filter(([key]) =>
			[
				"bootstrapReadiness",
				"depsReady",
				"environmentReady",
				"installStatus",
				"childRunId",
				"lastRelease",
			].includes(key),
		),
	);
}
