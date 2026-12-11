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

export function workItemSearch(search: Record<string, unknown>): {
	attempt?: string;
	file?: string;
} {
	const file =
		typeof search.file === "string" && isSafeAttemptFilePath(search.file)
			? search.file
			: undefined;
	return {
		attempt: uuidParam(search.attempt),
		file,
	};
}
