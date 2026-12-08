import { isSafeAttemptFilePath } from "@tedix/api-contract/schemas/web-push";

const UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidParam(value: unknown): string | undefined {
	return typeof value === "string" && UUID_PATTERN.test(value)
		? value
		: undefined;
}

export function computerLimitsSearch(search: Record<string, unknown>) {
	const resourceKey =
		typeof search.resourceKey === "string" &&
		search.resourceKey.length > 0 &&
		search.resourceKey.length <= 300
			? search.resourceKey
			: undefined;
	return {
		resourceKey,
		full: search.full === true || search.full === "true" ? true : undefined,
	};
}

export function workInteractionsSearch(search: Record<string, unknown>): {
	view: "inbox" | "outbox" | "audit";
	state: "open" | "all";
} {
	return {
		view:
			search.view === "outbox" || search.view === "audit"
				? search.view
				: ("inbox" as const),
		state: search.state === "open" ? ("open" as const) : ("all" as const),
	};
}

export function workApprovalsSearch(search: Record<string, unknown>): {
	proposal?: string;
	approval?: string;
} {
	return {
		proposal: uuidParam(search.proposal),
		approval: uuidParam(search.approval),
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
