/**
 * Announcements that a Work Item's wait-visible records changed (events,
 * attempt messages, request answers), so `workItems.wait` can sleep until
 * told instead of polling the database.
 *
 * Writers call `noteWorkItemChange` while they build or run a write. Notes
 * collect in the enclosing `withCoreStore` scope and reach the installed sink
 * only after that scope's work has settled, so an announcement never comes
 * before the commit it describes. A note for a write that then fails causes
 * one spurious wake, which a waiter answers with one read. Without a scope or
 * a sink a note is dropped; a waiter still sees the write on its next read.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface WorkItemChange {
	orgId: string;
	workItemId: string;
}

type WorkItemChangeSink = (changes: WorkItemChange[]) => void;

let sink: WorkItemChangeSink | undefined;
const notes = new AsyncLocalStorage<Map<string, WorkItemChange>>();

/** The Worker that can deliver announcements installs its sender once. */
export function installWorkItemChangeSink(next?: WorkItemChangeSink): void {
	sink = next;
}

/** Record that this scope wrote something a wait on the Work Item would see. */
export function noteWorkItemChange(
	orgId: string | null | undefined,
	workItemId: string | null | undefined,
): void {
	if (!orgId || !workItemId) return;
	notes.getStore()?.set(`${orgId}:${workItemId}`, { orgId, workItemId });
}

/**
 * Run `fn` collecting notes. The returned `flush` hands the notes collected so
 * far to the sink; call it only once the writes they describe have settled.
 */
export function collectWorkItemChanges<T>(fn: () => T | Promise<T>): {
	result: Promise<T>;
	flush(): void;
} {
	const pending = new Map<string, WorkItemChange>();
	return {
		result: notes.run(pending, async () => await fn()),
		flush() {
			if (!pending.size) return;
			const changes = [...pending.values()];
			pending.clear();
			try {
				sink?.(changes);
			} catch {
				// Waiters fall back to their next read.
			}
		},
	};
}
