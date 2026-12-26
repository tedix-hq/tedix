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

import type { LiveChangeTopic } from "@tedix/api-contract/schemas/dispatcher-health";

export interface WorkItemChange {
	orgId: string;
	workItemId: string;
}

export type CoreChange =
	| WorkItemChange
	| { workspaceId: string }
	| { supervisorOrgId: string; topic?: LiveChangeTopic }
	| ({ unreadOrgId: string } & UnreadAudience);

/**
 * Whose unread counts may have moved: everyone who has opened a workspace, or
 * one person on all their screens.
 */
export type UnreadAudience = { inWorkspaceId: string } | { userId: string };

type CoreChangeSink = (changes: CoreChange[]) => void;

let sink: CoreChangeSink | undefined;
const notes = new AsyncLocalStorage<Map<string, CoreChange>>();

/** The Worker that can deliver announcements installs its sender once. */
export function installCoreChangeSink(next?: CoreChangeSink): void {
	sink = next;
}

/** Relay via the private API binding when this Worker does not own the signal DO. */
export function relayCoreChanges(
	binding: unknown,
	changes: CoreChange[],
	waitUntil: (promise: Promise<unknown>) => void,
): void {
	const api = binding as
		| { announceCoreChanges(changes: CoreChange[]): Promise<void> }
		| undefined;
	if (!api) return;
	waitUntil(
		Promise.resolve()
			.then(() => api.announceCoreChanges(changes))
			.catch(() => undefined),
	);
}

/** Announce an awaited write without waiting for a long-running turn to finish. */
export function announceCommittedWorkItemChange(
	orgId: string,
	workItemId: string,
): void {
	deliver([{ orgId, workItemId }]);
}

/** Workspace events are committed independently of the caller's store scope. */
export function announceCommittedWorkspaceChange(workspaceId: string): void {
	deliver([{ workspaceId }]);
}

/**
 * Tell this organization's open screens something changed. Without a topic the
 * change is a Work one; a topic lets a screen read again only what it names.
 */
export function announceCommittedSupervisorChange(
	orgId: string,
	topic?: LiveChangeTopic,
): void {
	deliver([{ supervisorOrgId: orgId, ...(topic ? { topic } : {}) }]);
}

/** A workspace got something new, or a person read something or chose what to follow. */
export function announceUnreadChange(
	orgId: string,
	audience: UnreadAudience,
): void {
	deliver([{ unreadOrgId: orgId, ...audience }]);
}

/**
 * A kernel or workflow run, one of its events or one of its step records was
 * written. Without an organization there is nothing to tell.
 */
export function announceRunChange(orgId: string | null | undefined): void {
	if (orgId) announceCommittedSupervisorChange(orgId, "runs");
}

/**
 * A run saved a new version of a file, or a revision it was asked for started
 * or stopped: a screen waiting for that version reads again.
 */
export function announceRevisionChange(orgId: string | null | undefined): void {
	if (orgId) announceCommittedSupervisorChange(orgId, "revisions");
}

/** A run's status changed, so a revision that waits on the run may have too. */
export function announceRunStatusChange(
	orgId: string | null | undefined,
): void {
	announceRunChange(orgId);
	announceRevisionChange(orgId);
}

/** A tool approval request was written. */
export function announceApprovalChange(orgId: string): void {
	announceCommittedSupervisorChange(orgId, "approvals");
}

function deliver(changes: CoreChange[]): void {
	try {
		sink?.(changes);
	} catch {
		// Waiters fall back to their next read.
	}
}

/**
 * Record that this scope wrote something a wait on the Work Item would see. A
 * request that belongs to no Work Item still shows on the organization's open
 * screens.
 */
export function noteWorkItemChange(
	orgId: string | null | undefined,
	workItemId: string | null | undefined,
): void {
	if (!orgId) return;
	notes
		.getStore()
		?.set(
			`${orgId}:${workItemId ?? ""}`,
			workItemId ? { orgId, workItemId } : { supervisorOrgId: orgId },
		);
}

/**
 * Run `fn` collecting notes. The returned `flush` hands the notes collected so
 * far to the sink; call it only once the writes they describe have settled.
 */
export function collectWorkItemChanges<T>(fn: () => T | Promise<T>): {
	result: Promise<T>;
	flush(): void;
} {
	const pending = new Map<string, CoreChange>();
	return {
		result: notes.run(pending, async () => await fn()),
		flush() {
			if (!pending.size) return;
			const changes = [...pending.values()];
			pending.clear();
			deliver(changes);
		},
	};
}
