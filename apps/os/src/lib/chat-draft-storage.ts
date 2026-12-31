import { isPoppedOutWindow, popOutOpener } from "./desktop-pop-out";

/**
 * Where unsent text and files of a chat or a task comment are kept. Every window has its
 * own copy in session storage, so two windows never change each other's text.
 * A chat popped out into its own window also writes to the window it left.
 * Session storage ends when the Mac app quits, so the app also saves a copy in
 * local storage, under the signed-in account, for its next start.
 */
const DRAFTS = [
	"tedix.workspace-chat.draft.",
	"tedix.workspace-chat.attachments.",
	"tedix.workspace-chat.quotes.",
	"tedix.work-comment.draft.",
];
const OWNER = "tedix.workspace-chat.owner";
const SAVED = "tedix.workspace-chat.saved.";
/** Drafts the person set aside, kept across reloads under their account. */
const STASHED = "tedix.workspace-chat.stash.";
/** File edits not saved yet, see `FileDrafts`; removed together with the rest. */
export const SAVED_FILE_DRAFTS = "tedix.file-draft.saved.";
/** Sent messages not confirmed yet, see `workspace-chat-waiting`. */
export const WAITING_CHAT_SENDS = "tedix.workspace-chat.waiting.";
const PER_ACCOUNT = [SAVED, STASHED, SAVED_FILE_DRAFTS, WAITING_CHAT_SENDS];

const stashPrefix = (owner: string) =>
	`${STASHED}${encodeURIComponent(owner)}.`;

/** Where this account's stash of one workspace is kept in local storage. */
export function chatStashKey(workspaceId: string) {
	const owner = sessionStorage.getItem(OWNER) ?? "";
	return stashPrefix(owner) + workspaceId;
}

const savedPrefix = (owner: string) => `${SAVED}${encodeURIComponent(owner)}.`;

/** The account whose drafts this window holds. */
export const draftAccount = () => sessionStorage.getItem(OWNER);

/** Only the Mac app keeps drafts after it quits; a browser tab does not. */
export const keepsDraftsAfterQuit = () =>
	// A popped-out chat's window does not name the app in its user agent.
	navigator.userAgent.includes("TedixDesktop/") || isPoppedOutWindow();

/** The key of the copy that outlives the app; a browser tab has none. */
function savedKey(key: string): string | null {
	const account = draftAccount();
	if (!account || !keepsDraftsAfterQuit()) return null;
	// A side chat not yet started cannot be opened again after a restart.
	if (key.includes("side:")) return null;
	return savedPrefix(account) + key;
}

function removeKeys(storage: Storage, matches: (key: string) => boolean) {
	for (const key of Object.keys(storage))
		if (matches(key)) storage.removeItem(key);
}

const isDraft = (key: string) =>
	DRAFTS.some((prefix) => key.startsWith(prefix));

/** The name every page uses for a draft the Chat page kept under its own. */
function sharedDraftKey(key: string): string | undefined {
	const [, start, kind, name] =
		/^(.*tedix\.workspace-chat\.(draft|attachments)\.)(.+)$/.exec(key) ?? [];
	if (!start || !name) return;
	if (kind === "draft") {
		const [, scope, chat] = /^chat:(\[.*?\])\.(.+)$/.exec(name) ?? [];
		if (!scope || chat === "new") return;
		return `${start}${JSON.parse(scope)[1]}.${chat}`;
	}
	const [scope, chat] = JSON.parse(name) as [string, string | null];
	if (!chat || !/^chat:\[.*\]$/.test(scope)) return;
	return `${start}${JSON.stringify([JSON.parse(scope.slice(5))[1], chat])}`;
}

/** Up to Desktop 0.1.147 the Chat page and a workspace kept separate drafts. */
function shareChatPageDrafts(storage: Storage) {
	for (const key of Object.keys(storage)) {
		const shared = sharedDraftKey(key);
		if (!shared || storage.getItem(shared)) continue;
		storage.setItem(shared, storage.getItem(key) ?? "");
		storage.removeItem(key);
	}
}

/** Says whose drafts this window shows; drafts of anyone else are removed. */
export function openChatDrafts(next: string) {
	try {
		shareChatPageDrafts(sessionStorage);
		shareChatPageDrafts(localStorage);
		const owner = sessionStorage.getItem(OWNER);
		if (owner === next) return;
		if (owner !== null) removeKeys(sessionStorage, isDraft);
		sessionStorage.setItem(OWNER, next);
		removeKeys(localStorage, (key) =>
			PER_ACCOUNT.some(
				(prefix) =>
					key.startsWith(prefix) &&
					!key.startsWith(`${prefix}${encodeURIComponent(next)}.`),
			),
		);
	} catch {
		// Without storage there are no drafts to remove.
	}
}

/** Throws when storage is unavailable, as do the calls below. */
export function getChatDraftItem(key: string): string | null {
	const own = sessionStorage.getItem(key);
	// An empty entry was cleared in this window: do not bring it back.
	if (own !== null) return own || null;
	const saved = savedKey(key);
	const text = saved && localStorage.getItem(saved);
	if (text) sessionStorage.setItem(key, text);
	return text || null;
}

export function setChatDraftItem(key: string, value: string) {
	const saved = savedKey(key);
	if (!saved) {
		if (value) sessionStorage.setItem(key, value);
		else sessionStorage.removeItem(key);
		return;
	}
	const previous = sessionStorage.getItem(key);
	sessionStorage.setItem(key, value);
	popOutOpener()?.sessionStorage.setItem(key, value);
	if (value) localStorage.setItem(saved, value);
	// Another window may have saved its own text for this chat since.
	else if (localStorage.getItem(saved) === previous)
		localStorage.removeItem(saved);
}

/** Removes every unsent message and unsaved file edit kept on this device. */
export function clearChatDrafts() {
	try {
		removeKeys(sessionStorage, isDraft);
		removeKeys(localStorage, (key) =>
			PER_ACCOUNT.some((prefix) => key.startsWith(prefix)),
		);
	} catch {
		// Without storage there is nothing to remove.
	}
}
