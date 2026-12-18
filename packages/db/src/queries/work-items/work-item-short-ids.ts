import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { and, eq, or } from "drizzle-orm";
import { workItems } from "../../schema/work-items";
import { workItemIdStartsWith } from "./work-item-search";

export function normalizeWorkItemShortIds(
	shortIds: readonly string[],
): string[] {
	return [...new Set(shortIds.map((id) => id.toLowerCase()))]
		.filter((id) => /^[0-9a-f]{8}$/.test(id))
		.slice(0, 20);
}

export function buildWorkItemTitlesByShortIdsStatement(
	db: DbQueryClient,
	params: { orgId: string; shortIds: readonly string[] },
) {
	const storeWorkItems = coreTable(db, workItems);
	return db
		.select({ id: storeWorkItems.id, title: storeWorkItems.title })
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				or(...params.shortIds.map((id) => workItemIdStartsWith(db, id))),
			),
		)
		.limit(params.shortIds.length * 2);
}

export function matchWorkItemTitlesByShortIds(
	shortIds: readonly string[],
	rows: ReadonlyArray<{ id: string; title: string }>,
): Array<{ shortId: string; title: string }> {
	return shortIds.flatMap((shortId) => {
		const [match, ...others] = rows.filter((row) => row.id.startsWith(shortId));
		return match && !others.length ? [{ shortId, title: match.title }] : [];
	});
}

/**
 * Titles for 8-character short ids quoted in text. A short id that matches
 * no Work Item, or more than one, is left out.
 */
export async function listWorkItemTitlesByShortIds(
	db: DbQueryClient,
	params: { orgId: string; shortIds: readonly string[] },
): Promise<Array<{ shortId: string; title: string }>> {
	const shortIds = normalizeWorkItemShortIds(params.shortIds);
	if (!shortIds.length) return [];
	const rows = await buildWorkItemTitlesByShortIdsStatement(db, {
		orgId: params.orgId,
		shortIds,
	});
	return matchWorkItemTitlesByShortIds(shortIds, rows);
}
