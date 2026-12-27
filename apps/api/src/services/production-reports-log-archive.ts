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
 * with the product's own readers, once as requests do and once with the
 * archive in place of the databases it was made from, and returns counts and
 * whether the answers are equal.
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
	// Newer logs databases stay attached: they hold later calls of the same month.
	const attached = Object.fromEntries(
		Object.entries(env).filter(([name]) => !/^LOGS_DB_[12]$/.test(name)),
	);
	configureLogStore(detached, attached, [archive], main);
	const clients = [db, detached] as const;
	const rows: ProductionReportRun["rows"] = [];
	let complete = true;

	const costs = await archive.listPartitions({
		table: "tedi_call_costs",
		ownerId: organizationId,
	});
	if (!costs.length) rows.push({ table: "tedi_call_costs", archivedParts: 0 });
	const months = new Map(costs.map(({ from, to }) => [from, to]));
	for (const [from, to] of [...months].slice(-3)) {
		if (Date.now() >= deadline) {
			complete = false;
			break;
		}
		// Start at the newest archived call, or newer databases could fill the page.
		const newest = await archive.readPage<{ id: string; snapshotAt: string }>({
			table: "tedi_call_costs",
			ownerId: organizationId,
			from,
			to,
			order: "desc",
			limit: 1,
		});
		const cursor = newest.rows[0];
		if (!cursor) throw new Error("An archived month returned no call");
		const [live, archived] = await Promise.all(
			clients.map((client) =>
				listOrgCallCostLedger(client, {
					organizationId,
					from,
					to,
					cursor: { id: cursor.id, snapshotAt: cursor.snapshotAt },
					limit: ROWS_PER_READ,
				}),
			),
		);
		rows.push({
			table: "tedi_call_costs",
			archivedParts: costs.length,
			month: from.slice(0, 7),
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
