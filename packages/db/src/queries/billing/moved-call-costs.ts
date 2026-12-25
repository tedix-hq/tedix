import { and, asc, eq, gt, gte, lt, or } from "drizzle-orm";
import { getLogStores } from "../../log-stores";
import { tediCallCosts } from "../../schema/tedi-usage";
import {
	overlappingLogPartitions,
	readArchivedLogRows,
} from "../../utils/log-store";

const PAGE_ROWS = 5_000;

/** The call columns a rollup fold reads. */
const COLUMNS = {
	id: tediCallCosts.id,
	orgId: tediCallCosts.orgId,
	snapshotAt: tediCallCosts.snapshotAt,
	tediId: tediCallCosts.tediId,
	sessionType: tediCallCosts.sessionType,
	source: tediCallCosts.source,
	model: tediCallCosts.model,
	provider: tediCallCosts.provider,
	providerResource: tediCallCosts.providerResource,
	providerBaseUrl: tediCallCosts.providerBaseUrl,
	deployment: tediCallCosts.deployment,
	costBasis: tediCallCosts.costBasis,
	success: tediCallCosts.success,
	inputTokens: tediCallCosts.inputTokens,
	outputTokens: tediCallCosts.outputTokens,
	cacheReadTokens: tediCallCosts.cacheReadTokens,
	cacheWriteTokens: tediCallCosts.cacheWriteTokens,
	totalTokens: tediCallCosts.totalTokens,
	estimatedCostUsd: tediCallCosts.estimatedCostUsd,
	dataQuality: tediCallCosts.dataQuality,
};

export type MovedCall = Pick<
	typeof tediCallCosts.$inferSelect,
	keyof typeof COLUMNS
>;

/** An organization's calls from `fromDay` up to, not including, `endDay`. */
export interface CallRange {
	organizationId: string;
	fromDay: string;
	endDay: string;
}

/**
 * Hand every call that the logs databases and the archive hold in the range to
 * `onPage`, once each and a page at a time. A page can include calls Postgres
 * still holds: retention copies a call before it removes it.
 */
export async function readMovedCalls(
	db: object,
	{ organizationId, fromDay, endDay }: CallRange,
	onPage: (calls: MovedCall[]) => Promise<void>,
): Promise<void> {
	const stores = getLogStores(db);
	if (!stores) return;
	const partitions = await overlappingLogPartitions(stores.partitions, {
		from: fromDay,
		to: endDay,
	});
	const readers = [
		...partitions.map(
			(partition) =>
				(after?: MovedCall): Promise<MovedCall[]> =>
					partition
						.select(COLUMNS)
						.from(tediCallCosts)
						.where(
							and(
								eq(tediCallCosts.orgId, organizationId),
								gte(tediCallCosts.snapshotAt, after?.snapshotAt ?? fromDay),
								lt(tediCallCosts.snapshotAt, endDay),
								after &&
									or(
										gt(tediCallCosts.snapshotAt, after.snapshotAt),
										gt(tediCallCosts.id, after.id),
									),
							),
						)
						.orderBy(asc(tediCallCosts.snapshotAt), asc(tediCallCosts.id))
						.limit(PAGE_ROWS),
		),
		...(stores.archives ?? []).map(
			(source) =>
				async (after?: MovedCall): Promise<MovedCall[]> => {
					const rows = await readArchivedLogRows<MovedCall>(source, {
						table: "tedi_call_costs",
						ownerId: organizationId,
						from: fromDay,
						to: endDay,
						cursor: after && `${after.snapshotAt}\u0000${after.id}`,
						limit: PAGE_ROWS,
					});
					// Archived rows carry every column of the call.
					return rows.map(
						(row) =>
							Object.fromEntries(
								Object.keys(COLUMNS).map((key) => [
									key,
									row[key as keyof MovedCall],
								]),
							) as MovedCall,
					);
				},
		),
	];

	// Two of these stores can hold one call while one replaces the other.
	const seen = new Set<string>();
	const deliver = async (page: MovedCall[]) => {
		const calls = page.filter(({ id }) => !seen.has(id) && seen.add(id));
		if (calls.length) await onPage(calls);
	};
	await Promise.all(
		readers.map(async (read) => {
			let page = await read();
			while (page.length === PAGE_ROWS) {
				const [next] = await Promise.all([read(page.at(-1)), deliver(page)]);
				page = next;
			}
			await deliver(page);
		}),
	);
}
