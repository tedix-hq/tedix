import { and, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { tenantToolPolicyResourceGenerations as d1TenantToolPolicyResourceGenerations } from "../../schema/tenant-tool-policy";

/** Read a bounded resource vector; missing rows mean no mutation was recorded. */
export async function getTenantToolPolicyResourceGenerations(
	db: DbQueryClient,
	input: {
		organizationId: string;
		appIds: string[];
		toolRowId: string;
		connectionInstanceId: string;
	},
) {
	const tenantToolPolicyResourceGenerations = coreTable(
		db,
		d1TenantToolPolicyResourceGenerations,
	);
	const requested = [
		...input.appIds.map((id) => ({ kind: "app", id })),
		{ kind: "tool", id: input.toolRowId },
		{ kind: "connection", id: input.connectionInstanceId },
	];
	const ids = [...new Set(requested.map((item) => item.id))];
	const rows = await db
		.select()
		.from(tenantToolPolicyResourceGenerations)
		.where(
			and(
				eq(
					tenantToolPolicyResourceGenerations.organizationId,
					input.organizationId,
				),
				anyIds(db, tenantToolPolicyResourceGenerations.resourceId, ids),
			),
		);
	const map = new Map(
		rows.map((row) => [
			JSON.stringify([row.resourceKind, row.resourceId]),
			row.generation,
		]),
	);
	return requested.map((item) => ({
		...item,
		generation: map.get(JSON.stringify([item.kind, item.id])) ?? 0,
	}));
}
