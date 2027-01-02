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
	/** The exact tab chosen for display, and the request that brought it forward. */
	presentation?: { targetId: string; revision: string };
	/** Kept under a separate key that no model browser tool can use. */
	privatePreview?: { approvalId: string; expiresAt: number };
	/**
	 * False only while no tedi has ever controlled this browser. A tedi could
	 * have left something behind, so a sign-in is kept only from such a one.
	 */
	tediHeld?: boolean;
	/** The site whose kept sign-in this browser holds. No tedi may control it. */
	signedInSite?: string;
}

export function changeWorkspaceBrowserOwner(
	stored: WorkspaceCloudBrowser,
	owner: WorkspaceCloudBrowser["owner"],
): WorkspaceCloudBrowser {
	return {
		...stored,
		revision: crypto.randomUUID(),
		owner,
		tediHeld: owner === "tedi" || stored.tediHeld,
	};
}

/** An approved draft has its own browser, which no model browser tool can use. */
export function approvedPreviewKey(key: string) {
	return `${key}:approved-preview`;
}

export function cloudBrowserStateKey(key: string) {
	return `${key}:control`;
}

const active = new WeakMap<DurableObjectStorage, Set<string>>();

/**
 * One operation at a time per chat, including a complete model browser call.
 * The open panel asks for its status every few seconds, so anything a person
 * or tedi asked for waits its turn for up to `waitMs` instead of failing.
 */
export async function withWorkspaceCloudBrowser<T>(
	storage: DurableObjectStorage,
	key: string,
	busy: T,
	run: () => Promise<T>,
	waitMs = 0,
): Promise<T> {
	let keys = active.get(storage);
	if (!keys) {
		keys = new Set();
		active.set(storage, keys);
	}
	const deadline = Date.now() + waitMs;
	while (keys.has(key)) {
		if (Date.now() >= deadline) return busy;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	keys.add(key);
	try {
		return await run();
	} finally {
		keys.delete(key);
	}
}
