import type { DbQueryClient } from "../../query-client";
import type { TediMemoryDocumentRow } from "../../schema/tedi-memory";
import { TEDI_MEMORY_MOVE_PAGE } from "../tedi-memory-owner";
import { sharedTediMemoryStore } from "../tedi-memory-store";
import { listTediMemoryDocumentPage } from "../tedi-memory/transfer";
import type { TediMemoryCopySide } from "./types";

export function sharedTediMemoryCopySide(
	db: DbQueryClient,
	organizationId: string,
): TediMemoryCopySide {
	return {
		page: (afterId) =>
			listTediMemoryDocumentPage(db, {
				organizationId,
				afterId,
				limit: TEDI_MEMORY_MOVE_PAGE,
			}),
		// Parity reads the shared rows directly; the route fence is for writes.
		read: (tediId, query) =>
			sharedTediMemoryStore(db, { organizationId, tediId })(query),
	};
}

export async function readAllTediMemoryRows(side: TediMemoryCopySide) {
	const rows: TediMemoryDocumentRow[] = [];
	for (;;) {
		const page = await side.page(rows.at(-1)?.id);
		rows.push(...page);
		if (page.length < TEDI_MEMORY_MOVE_PAGE) return rows;
	}
}
