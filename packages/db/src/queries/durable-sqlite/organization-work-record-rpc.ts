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

/**
 * One relation that starts or ends at a pilot Work Item. `blocking` is the
 * shared store's readiness rule (`dependencyBlocks`) for a `blocks` edge at
 * the time of the copy; every other relation type never blocks.
 */
export type WorkRecordRelation = {
	id: string;
	fromWorkItemId: string;
	toWorkItemId: string;
	relationType: string;
	metadata: Record<string, JsonValue>;
	createdAt: string;
	blocking: boolean;
};

/** One external source attached to a pilot Work Item. */
export type WorkRecordSourceRef = {
	id: string;
	workItemId: string;
	projectId: string | null;
	provider: string;
	externalId: string;
	kind: string;
	externalUrl: string | null;
	title: string | null;
	contentHash: string | null;
	state: string;
	lastCheckedAt: string | null;
	lastChangedAt: string | null;
	missingSinceAt: string | null;
	tombstonedAt: string | null;
	attributedTo: string | null;
	metadata: Record<string, JsonValue>;
	createdAt: string;
	updatedAt: string | null;
};

/** Live reads leave tombstoned sources out, as `listWorkItemSources` does. */
export function visibleSource(source: Pick<WorkRecordSourceRef, "state">) {
	return source.state !== "tombstoned";
}

/** A relation or source that links this Work Item to another organization. */
export type WorkRecordDenied = { kind: "relation" | "source"; id: string };

/** The shared store's current rows for one Work Item. */
export type WorkRecordSource = {
	identity: WorkRecordIdentity;
	comments: WorkRecordComment[];
	wakes: WorkRecordWake[];
	/** Same-organization relations only; cross-organization ones are in `denied`. */
	relations: WorkRecordRelation[];
	sources: WorkRecordSourceRef[];
	/** IDs of the Work Items that block this one now, as `listActiveWorkItemBlockers` answers. */
	blockedBy: string[];
	denied: WorkRecordDenied[];
};

export type WorkRecordMismatch = {
	kind:
		| "identity"
		| "comment"
		| "wake"
		| "relation"
		| "source"
		| "readiness"
		| "visibility";
	id: string;
	reason: "missing" | "extra" | "changed";
};

export type WorkRecordParity = {
	workItemId: string;
	found: boolean;
	comments: number;
	wakes: number;
	relations: number;
	sources: number;
	/** Blockers and visible source IDs as the copy answers them. */
	blockedBy: string[];
	visibleSources: string[];
	/** Shared rows linking to another organization; they are never copied. */
	denied: WorkRecordDenied[];
	mismatches: WorkRecordMismatch[];
};

type Copied = { removedAt: string | null; copiedAt: string };

/** Every copied Work Item; removed rows keep their removal time. */
export type OrganizationWorkRecordSnapshot = {
	orgId: string;
	records: WorkRecordIdentity[];
	comments: (WorkRecordComment & { removedAt: string | null })[];
	wakes: WorkRecordWake[];
	relations: (WorkRecordRelation & Copied)[];
	sources: (WorkRecordSourceRef & Copied)[];
};

/** Which organization owns each Work Item and project a snapshot links to. */
export type WorkRecordLinkOwners = {
	workItems: Record<string, string>;
	projects: Record<string, string>;
};

export type OrganizationWorkRecordRestoreResult = {
	records: number;
	comments: number;
	wakes: number;
	relations: number;
	sources: number;
	replayed: boolean;
};

/**
 * The pilot organization's copy of Work identity, routing, latest admission,
 * comment history, wake outbox rows, relations and source references. The
 * shared store stays the record: sync brings one Work Item's copy level with
 * it and reports parity, including blocker readiness and source visibility.
 * Export and restore move the copy between stores; a restore keeps original
 * IDs, never reopens a finished wake or brings back a removed row, refuses a
 * link to another organization, and a repeated restore id changes nothing.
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
