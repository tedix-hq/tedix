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

/** How long a person's yes for one chat other people can open lasts. */
const SHARED_CHAT_SIGN_IN_MS = 8 * 3_600_000;

/** One person's kept sign-ins that a tedi may use from one shared chat. */
function sharedChatSignInPrefix(
	userId: string,
	chat: { workspaceId: string; conversationId: string },
) {
	return `shared-chat-sign-in:${JSON.stringify([userId, chat.workspaceId, chat.conversationId])}:`;
}

/**
 * In a chat other people can open, a tedi uses a kept sign-in only after its
 * owner said so for that chat. The answer is read again on every action.
 */
export async function setSharedChatSignIn(
	storage: DurableObjectStorage,
	userId: string,
	chat: { workspaceId: string; conversationId: string },
	site: string,
	allow: boolean,
): Promise<number | undefined> {
	const key = sharedChatSignInPrefix(userId, chat) + site;
	if (!allow) {
		await storage.delete(key);
		return undefined;
	}
	const until = Date.now() + SHARED_CHAT_SIGN_IN_MS;
	await storage.put(key, until);
	return until;
}

/** The sites allowed in this chat now, each with the time its use ends. */
export async function sharedChatSignIns(
	storage: DurableObjectStorage,
	userId: string,
	chat: { workspaceId: string; conversationId: string },
): Promise<Map<string, number>> {
	const prefix = sharedChatSignInPrefix(userId, chat);
	const allowed = new Map<string, number>();
	for (const [key, until] of await storage.list<number>({ prefix })) {
		if (until > Date.now()) allowed.set(key.slice(prefix.length), until);
		else await storage.delete(key);
	}
	return allowed;
}
