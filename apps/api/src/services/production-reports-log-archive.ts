import { postgresClientView } from "@tedix/db/core-store/client";
import { configureLogStore, getLogStores } from "@tedix/db/log-stores";
import { getProviderCostEvidenceRelationships } from "@tedix/db/queries/billing/provider-cost-evidence";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import { createR2ParquetLogArchiveSource } from "./r2-log-archive";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

const ROWS_PER_READ = 200;
const QUARANTINES = 10;

/**
 * Old call costs and quarantines have no reader an agent may use, and the
 * archive is skipped while its database is attached. This reads both tables
 * with the product's own readers, once as requests do and once from the
 * archive alone, and returns counts and whether the answers are equal.
 */
export async function runSealedLogArchiveReads({
	context,
	organizationId,
	deadline,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const { db, env } = context;
	const archive = createR2ParquetLogArchiveSource(env.TEDI_R2_BUCKET);
	const main = getLogStores(db)?.main ?? postgresClientView(db);
	const detached = postgresClientView(main);
	configureLogStore(detached, {}, [archive], main);
	const clients = [db, detached] as const;
	const rows: ProductionReportRun["rows"] = [];
	let complete = true;

	const costs = await archive.listPartitions({
		table: "tedi_call_costs",
		ownerId: organizationId,
	});
	if (!costs.length) rows.push({ table: "tedi_call_costs", archivedParts: 0 });
	const picked = new Set(
		[0, Math.floor(costs.length / 2), costs.length - 1].filter((i) => costs[i]),
	);
	for (const index of picked) {
		if (Date.now() >= deadline) {
			complete = false;
			break;
		}
		const { from, to } = costs[index]!;
		const [live, archived] = await Promise.all(
			clients.map((client) =>
				listOrgCallCostLedger(client, {
					organizationId,
					from,
					to,
					limit: ROWS_PER_READ,
				}),
			),
		);
		rows.push({
			table: "tedi_call_costs",
			archivedParts: costs.length,
			day: from.slice(0, 10),
			liveRows: live!.length,
			archiveRows: archived!.length,
			equal: JSON.stringify(live) === JSON.stringify(archived),
		});
	}

	const quarantines = await archive.readPage<{ gatewayLogId: string }>({
		table: "billing_usage_quarantines",
		ownerId: organizationId,
		order: "desc",
		limit: QUARANTINES,
	});
	const found = {
		liveRows: 0,
		archiveRows: 0,
		// Nothing compared is not an equal answer.
		equal: quarantines.rows.length > 0,
	};
	for (const { gatewayLogId } of quarantines.rows) {
		if (Date.now() >= deadline) {
			complete = false;
			break;
		}
		const [live, archived] = await Promise.all(
			clients.map(
				async (client) =>
					(
						await getProviderCostEvidenceRelationships(client, {
							orgId: organizationId,
							executionId: null,
							billingReservationId: null,
							gatewayLogId,
						})
					).quarantineSnapshot,
			),
		);
		if (live) found.liveRows++;
		if (archived) found.archiveRows++;
		found.equal &&= JSON.stringify(live) === JSON.stringify(archived);
	}
	rows.push({
		table: "billing_usage_quarantines",
		sampled: quarantines.rows.length,
		...found,
	});
	return { rows, complete, nextCursor: null, store: "logs + archive" };
}
