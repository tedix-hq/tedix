import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";

const PREFIX = "person-browser:";

export function workspaceCloudBrowserKey(scope: GuestTurnScope) {
	return (
		PREFIX +
		JSON.stringify([
			scope.workspaceId,
			scope.conversationId,
			scope.senderUserId,
		])
	);
}

export function isWorkspaceCloudBrowserKey(key: string) {
	return key.startsWith(PREFIX);
}

export interface WorkspaceCloudBrowser {
	sessionId: string;
	signature: string;
	revision: string;
	owner: "person" | "tedi";
}

export function cloudBrowserStateKey(key: string) {
	return `${key}:control`;
}

const active = new WeakMap<DurableObjectStorage, Set<string>>();

/** One operation at a time per chat, including a complete model browser call. */
export async function withWorkspaceCloudBrowser<T>(
	storage: DurableObjectStorage,
	key: string,
	busy: T,
	run: () => Promise<T>,
): Promise<T> {
	let keys = active.get(storage);
	if (!keys) {
		keys = new Set();
		active.set(storage, keys);
	}
	if (keys.has(key)) return busy;
	keys.add(key);
	try {
		return await run();
	} finally {
		keys.delete(key);
	}
}
