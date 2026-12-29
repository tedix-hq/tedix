import { isSafeAttemptFilePath } from "@tedix/api-contract/schemas/web-push";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidParam(value: unknown): string | undefined {
	return typeof value === "string" && UUID_PATTERN.test(value)
		? value
		: undefined;
}

/** Filters a sidebar page keeps in its address, such as the Limits filter. */
export function sidebarAppSearch(search: Record<string, unknown>) {
	const resourceKey =
		typeof search.resourceKey === "string" &&
		search.resourceKey.length > 0 &&
		search.resourceKey.length <= 300
			? search.resourceKey
			: undefined;
	return {
		resourceKey,
		agent:
			typeof search.agent === "string" &&
			/^[a-z0-9_-]{1,40}$/i.test(search.agent)
				? search.agent
				: undefined,
		full: search.full === true || search.full === "true" ? true : undefined,
	};
}

/** The Work Item page's tabs, Overview first. */
export const WORK_ITEM_TABS = [
	"overview",
	"runs",
	"activity",
	"evidence",
	"children",
] as const;
export type WorkItemTab = (typeof WORK_ITEM_TABS)[number];

export function workItemSearch(search: Record<string, unknown>): {
	attempt?: string;
	comment?: string;
	file?: string;
	news?: string;
	tab?: WorkItemTab;
} {
	const file =
		typeof search.file === "string" && isSafeAttemptFilePath(search.file)
			? search.file
			: undefined;
	const tab = WORK_ITEM_TABS.find((value) => value === search.tab);
	return {
		attempt: uuidParam(search.attempt),
		...(uuidParam(search.comment)
			? { comment: uuidParam(search.comment) }
			: {}),
		file,
		...(typeof search.news === "string" &&
		search.news.length > 0 &&
		search.news.length <= 200
			? { news: search.news }
			: {}),
		...(tab && tab !== "overview" ? { tab } : {}),
	};
}

/** The work group page's tabs, Overview first. */
export const WORK_CASE_TABS = ["overview", "items", "comments"] as const;
export type WorkCaseTab = (typeof WORK_CASE_TABS)[number];

export function workCaseSearch(search: Record<string, unknown>): {
	tab?: WorkCaseTab;
} {
	const tab = WORK_CASE_TABS.find((value) => value === search.tab);
	return tab && tab !== "overview" ? { tab } : {};
}
