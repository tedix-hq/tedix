import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";

export type WorkRunDraft = {
	attemptId: string;
	text: string;
	interrupt?: boolean;
	reference?: string;
	/** Stable UUID reused across retries so reconnect never duplicates a send. */
	requestId?: string;
	/** True while a send was initiated and awaits confirmation in `run.messages`. */
	queued?: boolean;
	/** A hosted send needs the native runner's receipt. */
	requiresDelivery?: boolean;
	updatedAt: number;
};

export interface DraftStorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

const LEGACY_PREFIX = "tedix:work-run-drafts:v1:";
const STORAGE_PREFIX = "tedix:work-run-drafts:v2:";

function defaultStorage(): DraftStorageLike | null {
	try {
		return typeof globalThis.localStorage !== "undefined"
			? globalThis.localStorage
			: null;
	} catch {
		return null;
	}
}

function storageKey(account: string, workItemId: string): string {
	return `${STORAGE_PREFIX}${encodeURIComponent(account)}:${workItemId}`;
}

function clearDraftKeys(prefixes: string[]) {
	try {
		const storage = globalThis.localStorage;
		for (const key of Object.keys(storage)) {
			if (prefixes.some((prefix) => key.startsWith(prefix)))
				storage.removeItem(key);
		}
	} catch {
		// Storage may be unavailable in private mode.
	}
}

/** Old drafts have no owner and cannot safely be restored. */
export function clearUnownedWorkRunDrafts() {
	clearDraftKeys([LEGACY_PREFIX]);
}

export function clearWorkRunDrafts() {
	clearDraftKeys([LEGACY_PREFIX, STORAGE_PREFIX]);
}

function isDraft(value: unknown): value is WorkRunDraft {
	if (!value || typeof value !== "object") return false;
	const row = value as Record<string, unknown>;
	return (
		typeof row.attemptId === "string" &&
		row.attemptId.length > 0 &&
		typeof row.text === "string" &&
		typeof row.updatedAt === "number" &&
		(row.interrupt === undefined || typeof row.interrupt === "boolean") &&
		(row.reference === undefined || typeof row.reference === "string") &&
		(row.requestId === undefined || typeof row.requestId === "string") &&
		(row.queued === undefined || typeof row.queued === "boolean") &&
		(row.requiresDelivery === undefined ||
			typeof row.requiresDelivery === "boolean")
	);
}

export function readWorkRunDrafts(
	account: string | undefined,
	workItemId: string,
	storage: DraftStorageLike | null = defaultStorage(),
): Record<string, WorkRunDraft> {
	if (!storage || !account || !workItemId) return {};
	try {
		const raw = storage.getItem(storageKey(account, workItemId));
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			return {};
		const result: Record<string, WorkRunDraft> = {};
		for (const [attemptId, entry] of Object.entries(parsed)) {
			if (isDraft(entry) && entry.attemptId === attemptId) {
				result[attemptId] = entry;
			}
		}
		return result;
	} catch {
		return {};
	}
}

function writeWorkRunDrafts(
	account: string | undefined,
	workItemId: string,
	drafts: Record<string, WorkRunDraft>,
	storage: DraftStorageLike | null = defaultStorage(),
): void {
	if (!storage || !account || !workItemId) return;
	try {
		const entries = Object.keys(drafts);
		if (entries.length === 0)
			storage.removeItem(storageKey(account, workItemId));
		else
			storage.setItem(storageKey(account, workItemId), JSON.stringify(drafts));
	} catch {
		// Ignore quota/private-mode storage failures; in-memory state still works.
	}
}

export function saveWorkRunDraft(
	account: string | undefined,
	workItemId: string,
	draft: WorkRunDraft,
	storage: DraftStorageLike | null = defaultStorage(),
): Record<string, WorkRunDraft> {
	const drafts = readWorkRunDrafts(account, workItemId, storage);
	const next = { ...drafts, [draft.attemptId]: draft };
	writeWorkRunDrafts(account, workItemId, next, storage);
	return next;
}

export function removeWorkRunDraft(
	account: string | undefined,
	workItemId: string,
	attemptId: string,
	storage: DraftStorageLike | null = defaultStorage(),
): Record<string, WorkRunDraft> {
	const drafts = readWorkRunDrafts(account, workItemId, storage);
	if (!(attemptId in drafts)) return drafts;
	const next = { ...drafts };
	delete next[attemptId];
	writeWorkRunDrafts(account, workItemId, next, storage);
	return next;
}

/**
 * Reconciles persisted drafts and queued follow-ups against the latest run
 * projection after a refresh or phone reconnect:
 * - A runner send is confirmed by its stored Work message. A workstation send
 *   stays retryable until that message also carries a native delivery receipt.
 * - Drafts for ended or replaced Attempts are never retargeted to a new
 *   Attempt; they are returned in `staleDrafts` for safe manual recovery.
 */
export function reconcileWorkRunDrafts(
	account: string | undefined,
	workItemId: string,
	run: Pick<ListWorkAttemptStepsResult, "attemptId" | "live" | "messages">,
	storage: DraftStorageLike | null = defaultStorage(),
): {
	drafts: Record<string, WorkRunDraft>;
	activeDraft: WorkRunDraft | undefined;
	staleDrafts: WorkRunDraft[];
	clearedRequestIds: string[];
} {
	const stored = readWorkRunDrafts(account, workItemId, storage);
	const messages = new Map(
		run.messages.map((message) => [message.id, message]),
	);
	const next: Record<string, WorkRunDraft> = {};
	const clearedRequestIds: string[] = [];
	let changed = false;

	for (const [attemptId, draft] of Object.entries(stored)) {
		const message = draft.requestId ? messages.get(draft.requestId) : undefined;
		if (
			attemptId === run.attemptId &&
			message &&
			(!draft.requiresDelivery || message.deliveredAt)
		) {
			clearedRequestIds.push(message.id);
			changed = true;
			continue;
		}
		next[attemptId] = draft;
	}

	if (changed) writeWorkRunDrafts(account, workItemId, next, storage);

	const activeAttemptId = run.live ? run.attemptId : null;
	const activeDraft = activeAttemptId ? next[activeAttemptId] : undefined;
	const staleDrafts = Object.values(next).filter(
		(draft) => draft.attemptId !== activeAttemptId,
	);
	return { drafts: next, activeDraft, staleDrafts, clearedRequestIds };
}
