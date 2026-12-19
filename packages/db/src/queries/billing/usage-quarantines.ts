/** Quarantine writes for gateway usage that cannot be billed. */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { billingUsageQuarantines as schemaBillingUsageQuarantines } from "../../schema/billing-usage";

export async function recordBillingUsageQuarantines(
	db: DbClient,
	rows: Array<{
		gatewayLogId: string;
		organizationId?: string | null;
		reason: (typeof schemaBillingUsageQuarantines.$inferInsert)["reason"];
		sourceSnapshotAt: string;
		metadata?: Record<string, JsonValue>;
		createdAt: string;
	}>,
): Promise<number> {
	const quarantines = coreTable(db, schemaBillingUsageQuarantines);
	let inserted = 0;
	// Seven bound values per row; ten stays below D1's 100-variable ceiling.
	const chunkSize = coreStore(db) === "postgres" ? 200 : 10;
	for (let offset = 0; offset < rows.length; offset += chunkSize) {
		const chunk = rows.slice(offset, offset + chunkSize);
		if (chunk.length === 0) continue;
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
