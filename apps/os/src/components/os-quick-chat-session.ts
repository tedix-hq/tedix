import { osApi } from "@/lib/api";

/** The widget reads this code as "no tedi for this person", never Offline. */
class QuickChatTediUnavailableError extends Error {
	readonly code = "tedi_unavailable";
	constructor() {
		super("No tedi is available to you here.");
	}
}

/**
 * Try the requested tedi, the organization default, then other allowed tedis.
 * If the organization never published a selection, try its active tedis.
 */
export async function getQuickChatTediCandidates(
	requestedTediId?: string,
): Promise<string[]> {
	const current = await osApi.userSettings.getContext({});
	const organization = await osApi.organizations.get({
		organizationId: current.organization.id,
	});
	const selection = organization.metadata?.tediWidget?.tediSelection;
	const active = selection
		? []
		: (await osApi.tedis.list({ limit: 100 })).data
				.filter((tedi) => tedi.status === "active")
				.map((tedi) => tedi.id);
	const allowed = selection?.allowedTediIds ?? active;
	return [
		...new Set(
			[requestedTediId, selection?.defaultTediId, ...allowed].filter(
				(id): id is string => typeof id === "string" && allowed.includes(id),
			),
		),
	];
}

/** A refusal about this tedi, not about the connection or the page. */
function isTediRefusal(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const { code, data, message } = error as {
		code?: unknown;
		data?: { reason?: unknown };
		message?: unknown;
	};
	if (typeof message === "string" && /first-party route/i.test(message))
		return false;
	return (
		code === "FORBIDDEN" ||
		code === "NOT_FOUND" ||
		(code === "SERVICE_UNAVAILABLE" && data?.reason === "worker_unavailable")
	);
}

/**
 * Mints a session with the first candidate the API accepts. Only refusals of
 * a particular tedi move on to the next; a network or server failure stays a
 * failure so the widget can say it is offline.
 */
export async function createSessionWithFallback<T>(
	candidates: readonly string[],
	create: (tediId: string) => Promise<T>,
): Promise<T> {
	for (const tediId of candidates) {
		try {
			return await create(tediId);
		} catch (error) {
			if (!isTediRefusal(error)) throw error;
		}
	}
	throw new QuickChatTediUnavailableError();
}
