import { isRecord } from "@tedix/api-contract/utils/is-record";
import { paginateSortedList } from "./list-pagination";

export const TOOLS_LIST_PAGE_SIZE = 200;

export function paginateSortedToolsList<T>(
	tools: T[],
	cursor: unknown,
): { ok: true; tools: T[]; nextCursor?: string } | { ok: false } {
	// A partial list without stable names could silently skip tools.
	if (
		!tools.every(
			(tool): tool is T & { name: string } =>
				isRecord(tool) && typeof tool.name === "string" && tool.name.length > 0,
		)
	)
		return { ok: true, tools };

	const page = paginateSortedList(
		tools,
		cursor,
		"tools-after:",
		TOOLS_LIST_PAGE_SIZE,
		(tool) => tool.name,
	);
	if (!page) return { ok: false };
	return { ok: true, tools: page.items, nextCursor: page.nextCursor };
}
