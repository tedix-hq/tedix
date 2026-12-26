/**
 * Counts rows of published sites that name a billing read, for the count of
 * every store (Work bb615848). Each site counts its own rows.
 */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import {
	type BillingReadPosition,
	countInStores,
} from "@tedix/api-contract/utils/billing-read-counts";
import { listSiteSlugs } from "@tedix/db/queries/billing-figure-stores-report";
import { countCmsBillingReads } from "./cms-provider-resources";
import type { ProductionReportRunInput } from "./production-reports-types";

export const SITES_CURSOR = "sites:";
const SITES_PER_PAGE = 10;

export async function countSites({
	context,
	cursor = SITES_CURSOR,
}: ProductionReportRunInput) {
	const [open = "", from] = cursor
		.slice(SITES_CURSOR.length)
		.split("|")
		.map(decodeURIComponent);
	const slugs = (await listSiteSlugs(context.db)).filter(
		(slug) => slug >= open,
	);
	const batch = slugs.slice(0, SITES_PER_PAGE);
	const { stores, next } = await countInStores(
		batch,
		// A site removed since the last page has nothing to go on in.
		from && batch[0] === open
			? (JSON.parse(from) as BillingReadPosition)
			: undefined,
		(slug, at) => countCmsBillingReads(context.env, slug, at),
	);
	const read = { store: "sites", storesRead: 0, storesUnavailable: 0 };
	const rows: ProductionReportRow[] = [read];
	for (const [index, store] of stores.entries()) {
		if ("error" in store) {
			read.storesUnavailable++;
			continue;
		}
		if (index !== next?.store) read.storesRead++;
		for (const { failed, ...count } of store.counts)
			rows.push({ store: "sites", ...count, ...(failed && { failed: 1 }) });
	}
	const following = next ? batch[next.store] : slugs[SITES_PER_PAGE];
	return {
		rows,
		complete: read.storesUnavailable === 0,
		nextCursor:
			following === undefined
				? null
				: SITES_CURSOR +
					[following, ...(next?.from ? [JSON.stringify(next.from)] : [])]
						.map(encodeURIComponent)
						.join("|"),
	};
}
