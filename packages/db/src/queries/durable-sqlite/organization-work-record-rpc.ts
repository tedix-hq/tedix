import type { JsonValue } from "@tedix/api-contract/schemas/common";

/**
 * What identifies a Work Item and decides where it runs: its original ID,
 * creation time, routing fields and the latest admission decision.
 */
export type WorkRecordIdentity = {
	id: string;
	orgId: string;
	createdAt: string;
	version: number;
	title: string;
	disposition: string;
	workKind: string | null;
	priority: string | null;
	projectId: string | null;
	parentWorkItemId: string | null;
	accountableOwnerType: string | null;
	accountableOwnerId: string | null;
	executorType: string | null;
	executorId: string | null;
	dispatchState: string | null;
	startAt: string | null;
	admission: {
		id: string;
		workItemVersion: number;
		decision: string;
		executorType: string;
		executorId: string;
		decidedAt: string;
	} | null;
};

export type WorkRecordComment = {
	id: string;
	workItemId: string;
	authorType: string;
	authorId: string | null;
	body: string;
	metadata: Record<string, JsonValue>;
	createdAt: string;
};

/** One durable wake outbox row raised by this Work Item, its events or requests. */
export type WorkRecordWake = {
	id: string;
	workItemId: string;
	sourceKind: string;
	sourceId: string;
	dueAt: string;
	completedAt: string | null;
};

/** The shared store's current rows for one Work Item. */
export type WorkRecordSource = {
	identity: WorkRecordIdentity;
	comments: WorkRecordComment[];
	wakes: WorkRecordWake[];
};

export type WorkRecordMismatch = {
	kind: "identity" | "comment" | "wake";
	id: string;
	reason: "missing" | "extra" | "changed";
};

export type WorkRecordParity = {
	workItemId: string;
	found: boolean;
	comments: number;
	wakes: number;
	mismatches: WorkRecordMismatch[];
};

/** Every copied Work Item; removed comments keep their removal time. */
export type OrganizationWorkRecordSnapshot = {
	orgId: string;
	records: WorkRecordIdentity[];
	comments: (WorkRecordComment & { removedAt: string | null })[];
	wakes: WorkRecordWake[];
};

export type OrganizationWorkRecordRestoreResult = {
	records: number;
	comments: number;
	wakes: number;
	replayed: boolean;
};

/**
 * The pilot organization's copy of Work identity, routing, latest admission,
 * comment history and wake outbox rows. The shared store stays the record:
 * sync brings one Work Item's copy level with it and reports parity. Export
 * and restore move the copy between stores; a restore keeps original IDs,
 * never reopens a finished wake or brings back a removed comment, and a
 * repeated restore id changes nothing.
 */
export interface OrganizationWorkRecordRuntime {
	organizationWorkRecordSync(input: {
		orgId: string;
		workItemId: string;
	}): Promise<WorkRecordParity>;
	/** Compare the copy with the shared store without writing either. */
	organizationWorkRecordParity(input: {
		orgId: string;
		workItemId: string;
	}): Promise<WorkRecordParity>;
	organizationWorkRecordExport(input: {
		orgId: string;
	}): Promise<OrganizationWorkRecordSnapshot>;
	organizationWorkRecordRestore(input: {
		orgId: string;
		restoreId: string;
		authorizedBy: string;
		snapshot: OrganizationWorkRecordSnapshot;
	}): Promise<OrganizationWorkRecordRestoreResult | { refused: string }>;
}
