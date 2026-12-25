import { asc, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { workstationLeases as leases } from "../schema-pg/core";
import type { WorkstationLeaseRefs } from "./durable-sqlite/organization-machine-rpc";
import { sharedLeaseMetadata } from "./workstation-lease-payload";

export interface InlineLease {
	orgId: string;
	leaseId: string;
	body: WorkstationLeaseRefs;
}

export async function readInlineLeases(
	db: DbQueryClient,
): Promise<InlineLease[]> {
	const rows = await db
		.select({
			leaseId: leases.id,
			orgId: leases.orgId,
			approvalIds: leases.approvalIds,
			artifactRefs: leases.artifactRefs,
			capabilities: leases.capabilities,
			adapters: leases.adapters,
			metadata: leases.metadata,
		})
		.from(leases)
		.where(isNull(leases.payloadRevision))
		.orderBy(asc(leases.id))
		.limit(2001);
	if (rows.length > 2000) throw new Error("Inline lease report limit exceeded");
	return rows.map(({ leaseId, orgId, ...body }) => {
		if (!orgId) throw new Error("Inline lease has no organization");
		return { leaseId, orgId, body };
	});
}

/** Publish all verified revisions together. Restore uses the same before-images
 * and refuses to undo a later edit to a revision or its shared metadata. */
export async function swapLeaseBodies(
	db: DbQueryClient,
	leases: (InlineLease & { revision: string })[],
	direction: "publish" | "restore",
) {
	const input = leases.map(({ leaseId, orgId, body, revision }) => {
		const pointer = {
			approvalIds: [],
			artifactRefs: [],
			capabilities: [],
			adapters: [],
			metadata: sharedLeaseMetadata(body.metadata),
		};
		const publish = direction === "publish";
		return {
			id: leaseId,
			org: orgId,
			before: publish ? body : pointer,
			after: publish ? pointer : body,
			prior: publish ? null : revision,
			next: publish ? revision : null,
		};
	});
	const rows = await db.all(sql`
		WITH wanted AS (
			SELECT * FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb)
			AS w(id text, org text, before jsonb, after jsonb, prior text, next text)
		), matched AS MATERIALIZED (
			SELECT l.id FROM workstation_leases l JOIN wanted w ON l.id=w.id AND l.org_id=w.org
			WHERE l.payload_revision IS NOT DISTINCT FROM w.prior
				AND l.approval_ids=w.before->'approvalIds' AND l.artifact_refs=w.before->'artifactRefs'
				AND l.capabilities=w.before->'capabilities' AND l.adapters=w.before->'adapters'
				AND l.metadata=w.before->'metadata'
			ORDER BY l.id FOR UPDATE OF l
		)
		UPDATE workstation_leases l SET payload_revision=w.next, approval_ids=w.after->'approvalIds',
			artifact_refs=w.after->'artifactRefs', capabilities=w.after->'capabilities',
			adapters=w.after->'adapters', metadata=w.after->'metadata'
		FROM wanted w JOIN matched m ON w.id=m.id WHERE l.id=w.id
			AND (SELECT count(*) FROM matched)=${leases.length}
			AND (${direction}='restore' OR (SELECT count(*) FROM workstation_leases WHERE payload_revision IS NULL)=${leases.length})
		RETURNING l.id
	`);
	if (rows.length !== leases.length)
		throw new Error("Lease bodies changed before replacement");
}
