import { TASK_FILE_PROVIDER } from "@tedix/api-contract/schemas/task-files";
import { and, eq, inArray, isNull, lt, ne } from "drizzle-orm";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workItemSources } from "../../schema-pg/tables/work";
import { chunkForBoundParams } from "../../utils/batch";

/** Grace period before a source observed missing is eligible for tombstoning. */
const DEFAULT_TOMBSTONE_GRACE_HOURS = 72;

/** Kept well under D1's per-statement bound-parameter ceiling. */
const SEEN_ID_CHUNK = 50;

/** Retire a pasted task link while keeping its source history. */
export async function removeWorkItemSource(
	db: DbQueryClient,
	input: { orgId: string; workItemId: string; sourceId: string; now: string },
): Promise<boolean> {
	const [removed] = await db
		.update(workItemSources)
		.set({
			state: "tombstoned",
			tombstonedAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(workItemSources.id, input.sourceId),
				eq(workItemSources.orgId, input.orgId),
				eq(workItemSources.workItemId, input.workItemId),
				isNull(workItemSources.projectId),
				eq(workItemSources.kind, "page"),
				eq(workItemSources.externalId, workItemSources.externalUrl),
				ne(workItemSources.state, "tombstoned"),
			),
		)
		.returning({ id: workItemSources.id });
	if (removed) noteWorkItemChange(input.orgId, input.workItemId);
	return Boolean(removed);
}

/** Take an uploaded file off its task. */
export async function removeTaskFileSource(
	db: DbQueryClient,
	input: { orgId: string; workItemId: string; fileId: string; now: string },
): Promise<boolean> {
	const [removed] = await db
		.update(workItemSources)
		.set({
			state: "tombstoned",
			tombstonedAt: input.now,
			updatedAt: input.now,
		})
		.where(
			and(
				eq(workItemSources.orgId, input.orgId),
				eq(workItemSources.workItemId, input.workItemId),
				isNull(workItemSources.projectId),
				eq(workItemSources.provider, TASK_FILE_PROVIDER),
				eq(workItemSources.externalId, input.fileId),
				ne(workItemSources.state, "tombstoned"),
			),
		)
		.returning({ id: workItemSources.id });
	if (removed) noteWorkItemChange(input.orgId, input.workItemId);
	return Boolean(removed);
}

/**
 * Mark the sources a sweep did NOT return for a provider as missing.
 *
 * `seenExternalIds` is the full set the sweep observed for this owner+provider;
 * anything current and absent from it is now missing. This is the delete-detection
 * path a timestamp poll cannot give you — a deleted page simply stops appearing.
 *
 * Report-only in effect: rows move `current|changed → missing` and start the
 * grace clock. Nothing is destroyed, and a later attach revives them.
 * With `dryRun`, returns the count that would be marked and updates nothing.
 */
export async function markMissingSources(
	db: DbQueryClient,
	params: {
		orgId: string;
		provider: string;
		projectId?: string;
		seenExternalIds: string[];
		now: string;
	},
	options: { dryRun?: boolean } = {},
): Promise<{ marked: number }> {
	const conditions = [
		eq(workItemSources.orgId, params.orgId),
		eq(workItemSources.provider, params.provider),
		inArray(workItemSources.state, ["current", "changed"]),
	];
	if (params.projectId) {
		conditions.push(eq(workItemSources.projectId, params.projectId));
	}

	// The seen-set cannot be inlined as a `NOT IN`: D1 caps bound parameters per
	// STATEMENT, and splitting the list across several `NOT IN` conditions leaves
	// every parameter in the same statement — it does not help at all. Read the
	// attached set, diff in memory, then update by id in bounded chunks.
	const attached = await db
		.select({
			id: workItemSources.id,
			externalId: workItemSources.externalId,
		})
		.from(workItemSources)
		.where(and(...conditions));

	const seen = new Set(params.seenExternalIds);
	const missingIds = attached
		.filter((row) => !seen.has(row.externalId))
		.map((row) => row.id);
	if (missingIds.length === 0 || options.dryRun) {
		return { marked: missingIds.length };
	}

	let marked = 0;
	for (const idChunk of chunkForBoundParams(missingIds, SEEN_ID_CHUNK)) {
		const rows = await db
			.update(workItemSources)
			.set({
				state: "missing",
				missingSinceAt: params.now,
				lastCheckedAt: params.now,
				updatedAt: params.now,
			})
			.where(inArray(workItemSources.id, idChunk))
			.returning({
				id: workItemSources.id,
				workItemId: workItemSources.workItemId,
			});
		marked += rows.length;
		for (const row of rows) noteWorkItemChange(params.orgId, row.workItemId);
	}

	return { marked };
}

type TombstoneMissingSourcesParams = {
	orgId: string;
	now: string;
	graceHours?: number;
	provider?: string;
	projectId?: string;
};

function tombstoneCandidateWhere(params: TombstoneMissingSourcesParams) {
	const graceMs =
		(params.graceHours ?? DEFAULT_TOMBSTONE_GRACE_HOURS) * 3_600_000;
	const cutoff = new Date(Date.parse(params.now) - graceMs).toISOString();

	const conditions = [
		eq(workItemSources.orgId, params.orgId),
		eq(workItemSources.state, "missing"),
		lt(workItemSources.missingSinceAt, cutoff),
	];
	if (params.provider) {
		conditions.push(eq(workItemSources.provider, params.provider));
	}
	if (params.projectId) {
		conditions.push(eq(workItemSources.projectId, params.projectId));
	}
	return and(...conditions);
}

/** Read-only preview of `tombstoneMissingSources`: the ids it would tombstone. */
export async function listTombstoneCandidateSources(
	db: DbQueryClient,
	params: TombstoneMissingSourcesParams,
): Promise<{ tombstoned: string[] }> {
	const rows = await db
		.select({ id: workItemSources.id })
		.from(workItemSources)
		.where(tombstoneCandidateWhere(params));
	return { tombstoned: rows.map((r) => r.id) };
}

/**
 * Tombstone sources that have stayed missing past the grace period.
 *
 * Deliberately a second, delayed step rather than tombstoning on first miss: a
 * revoked OAuth token or a transient provider error makes every source look
 * deleted at once, and an eager sweep would tombstone an entire engagement's
 * context on one bad run.
 */
export async function tombstoneMissingSources(
	db: DbQueryClient,
	params: TombstoneMissingSourcesParams,
): Promise<{ tombstoned: string[] }> {
	const rows = await db
		.update(workItemSources)
		.set({
			state: "tombstoned",
			tombstonedAt: params.now,
			updatedAt: params.now,
		})
		.where(tombstoneCandidateWhere(params))
		.returning({
			id: workItemSources.id,
			workItemId: workItemSources.workItemId,
		});
	for (const row of rows) noteWorkItemChange(params.orgId, row.workItemId);

	return { tombstoned: rows.map((r) => r.id) };
}
