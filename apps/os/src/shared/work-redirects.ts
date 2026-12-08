/**
 * Work URL aliases for document requests and client-side navigation.
 */
export const LEGACY_WORK_SEARCH = {
	"/work/attention": { view: "feed", filter: "attention" },
	"/work/needs-you": { view: "deck" },
	"/work/portfolio": { app: "portfolio" },
	"/work/agents": { app: "agents" },
	"/work/office": { app: "office" },
	"/office": { app: "office" },
	"/work/outbound": { app: "outbound" },
	"/work/attempts": { view: "feed", filter: "history" },
	"/work/history": { view: "feed", filter: "history" },
	"/work/recovery": { view: "feed", filter: "stalled" },
	"/work/stalled": { view: "feed", filter: "stalled" },
	"/work/queue": { view: "feed", filter: "queue" },
} as const;

/** Finished work used to be `/work/queue?disposition=completed`. */
export function legacyWorkQueueSearch(search: { disposition?: unknown }) {
	return search.disposition === "completed"
		? LEGACY_WORK_SEARCH["/work/history"]
		: LEGACY_WORK_SEARCH["/work/queue"];
}

export function legacyWorkSearch(pathname: string, disposition?: unknown) {
	const path = pathname.replace(/\/$/, "");
	if (!Object.hasOwn(LEGACY_WORK_SEARCH, path)) return null;
	return path === "/work/queue"
		? legacyWorkQueueSearch({ disposition })
		: LEGACY_WORK_SEARCH[path as keyof typeof LEGACY_WORK_SEARCH];
}

export function legacyWorkRedirect(url: URL): string | null {
	const search = legacyWorkSearch(
		url.pathname,
		url.searchParams.get("disposition"),
	);
	return search
		? new URL(`/work?${new URLSearchParams(search)}`, url.origin).href
		: null;
}
