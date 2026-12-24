import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import type { WorkstationLeaseRow } from "../schema/workstations";
import { auditDeliveryBindings } from "./audit-delivery-context";
import type { WorkstationLeasePayloadStore } from "./durable-sqlite/organization-machine-rpc";
import { workstationLeases } from "../schema-pg/core";

export function leasePayloadStore(db: DbQueryClient, orgId: string) {
	const env = auditDeliveryBindings(db) as
		| {
				API_SERVICE?: WorkstationLeasePayloadStore;
				WORKSPACE_RUNTIME?: WorkstationLeasePayloadStore;
				ORGANIZATION_INTERACTION_PILOT?: string;
		  }
		| undefined;
	if (env?.ORGANIZATION_INTERACTION_PILOT === orgId) {
		if (!env.WORKSPACE_RUNTIME)
			throw new Error("Missing organization payload store");
		return env.WORKSPACE_RUNTIME;
	}
	return env?.API_SERVICE;
}

/** Only the portable lease payload. Body-generation credentials stay in core. */
export async function readWorkstationLeasePayload(
	db: DbQueryClient,
	input: { orgId: string; leaseId: string },
) {
	const [row] = await db
		.select({
			leaseId: workstationLeases.id,
			workItemId: workstationLeases.workItemId,
			attemptId: workstationLeases.attemptId,
			status: workstationLeases.status,
			updatedAt: workstationLeases.updatedAt,
			capabilities: workstationLeases.capabilities,
			adapters: workstationLeases.adapters,
			approvalIds: workstationLeases.approvalIds,
			artifactRefs: workstationLeases.artifactRefs,
			payloadRevision: workstationLeases.payloadRevision,
			metadata: workstationLeases.metadata,
		})
		.from(workstationLeases)
		.where(
			and(
				eq(workstationLeases.orgId, input.orgId),
				eq(workstationLeases.id, input.leaseId),
			),
		)
		.limit(1);
	if (!row) return null;
	const {
		leaseId,
		workItemId,
		attemptId,
		status,
		updatedAt,
		payloadRevision,
		...payload
	} = row;
	return {
		leaseId,
		workItemId,
		attemptId,
		status,
		updatedAt,
		payloadRevision,
		payload,
	};
}

export async function resolveLeaseBody(db: DbClient, row: WorkstationLeaseRow) {
	if (!row.payloadRevision) return row;
	const store = row.orgId && leasePayloadStore(db, row.orgId);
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
