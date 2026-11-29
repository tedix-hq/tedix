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
	updatedAt: number;
};

export interface DraftStorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem(key: string): void;
}

const STORAGE_PREFIX = "tedix:work-run-drafts:v1:";

function defaultStorage(): DraftStorageLike | null {
	try {
		return typeof globalThis.localStorage !== "undefined"
			? globalThis.localStorage
			: null;
	} catch {
		return null;
	}
}

function storageKey(workItemId: string): string {
	return `${STORAGE_PREFIX}${workItemId}`;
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
		(row.queued === undefined || typeof row.queued === "boolean")
	);
}

export function readWorkRunDrafts(
	workItemId: string,
	storage: DraftStorageLike | null = defaultStorage(),
): Record<string, WorkRunDraft> {
	if (!storage || !workItemId) return {};
	try {
		const raw = storage.getItem(storageKey(workItemId));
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
	workItemId: string,
	drafts: Record<string, WorkRunDraft>,
	storage: DraftStorageLike | null = defaultStorage(),
): void {
	if (!storage || !workItemId) return;
	try {
		const entries = Object.keys(drafts);
		if (entries.length === 0) storage.removeItem(storageKey(workItemId));
		else storage.setItem(storageKey(workItemId), JSON.stringify(drafts));
	} catch {
		// Ignore quota/private-mode storage failures; in-memory state still works.
	}
}

export function saveWorkRunDraft(
	workItemId: string,
	draft: WorkRunDraft,
	storage: DraftStorageLike | null = defaultStorage(),
): Record<string, WorkRunDraft> {
	const drafts = readWorkRunDrafts(workItemId, storage);
	const next = { ...drafts, [draft.attemptId]: draft };
	writeWorkRunDrafts(workItemId, next, storage);
	return next;
}

export function removeWorkRunDraft(
	workItemId: string,
	attemptId: string,
	storage: DraftStorageLike | null = defaultStorage(),
): Record<string, WorkRunDraft> {
	const drafts = readWorkRunDrafts(workItemId, storage);
	if (!(attemptId in drafts)) return drafts;
	const next = { ...drafts };
	delete next[attemptId];
	writeWorkRunDrafts(workItemId, next, storage);
	return next;
}

/**
 * Reconciles persisted drafts and queued follow-ups against the latest run
 * projection after a refresh or phone reconnect:
 * - If a queued draft's `requestId` is already present in `run.messages`,
 *   it was confirmed on the server and is cleared automatically (no duplicate).
 * - Drafts for ended or replaced Attempts are never retargeted to a new
 *   Attempt; they are returned in `staleDrafts` for safe manual recovery.
 */
export function reconcileWorkRunDrafts(
	workItemId: string,
	run: Pick<ListWorkAttemptStepsResult, "attemptId" | "live" | "messages">,
	storage: DraftStorageLike | null = defaultStorage(),
): {
	drafts: Record<string, WorkRunDraft>;
	activeDraft: WorkRunDraft | undefined;
	staleDrafts: WorkRunDraft[];
	clearedRequestIds: string[];
} {
	const stored = readWorkRunDrafts(workItemId, storage);
	const confirmedIds = new Set(run.messages.map((message) => message.id));
	const next: Record<string, WorkRunDraft> = {};
	const clearedRequestIds: string[] = [];
	let changed = false;

	for (const [attemptId, draft] of Object.entries(stored)) {
		if (
			attemptId === run.attemptId &&
			draft.requestId &&
			confirmedIds.has(draft.requestId)
		) {
			clearedRequestIds.push(draft.requestId);
			changed = true;
			continue;
		}
		next[attemptId] = draft;
	}

	if (changed) writeWorkRunDrafts(workItemId, next, storage);

	const activeAttemptId = run.live ? run.attemptId : null;
	const activeDraft = activeAttemptId ? next[activeAttemptId] : undefined;
	const staleDrafts = Object.values(next).filter(
		(draft) => draft.attemptId !== activeAttemptId,
	);
	return { drafts: next, activeDraft, staleDrafts, clearedRequestIds };
}
