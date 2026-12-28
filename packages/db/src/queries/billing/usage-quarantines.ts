/** Quarantine writes for gateway usage that cannot be billed. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../../client";
import { billingUsageQuarantines } from "../../schema-pg/tables/billing";

export async function recordBillingUsageQuarantines(
	db: DbClient,
	rows: Array<{
		gatewayLogId: string;
		organizationId?: string | null;
		reason: (typeof billingUsageQuarantines.$inferInsert)["reason"];
		sourceSnapshotAt: string;
		metadata?: Record<string, JsonValue>;
		createdAt: string;
	}>,
): Promise<number> {
	const quarantines = billingUsageQuarantines;
	let inserted = 0;
	const chunkSize = 200;
	for (let offset = 0; offset < rows.length; offset += chunkSize) {
		const chunk = rows.slice(offset, offset + chunkSize);
		const created = await db
			.insert(quarantines)
			.values(
				chunk.map((row) => ({
					id: `gateway:${row.gatewayLogId}`,
					gatewayLogId: row.gatewayLogId,
					organizationId: row.organizationId ?? null,
					reason: row.reason,
					sourceSnapshotAt: row.sourceSnapshotAt,
					metadata: row.metadata ?? {},
					createdAt: row.createdAt,
				})),
			)
			.onConflictDoNothing()
			.returning({ id: quarantines.id });
		inserted += created.length;
	}
	return inserted;
}
