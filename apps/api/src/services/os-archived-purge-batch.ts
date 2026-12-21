import type {
	OsArchivedPurgeKind,
	OsArchivedPurgeKindResult,
	OsArchivedPurgeResult,
	OsArchivedPurgeSkipReason,
} from "@tedix/api-contract/schemas/os-workspaces";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	insertAuditEventsBatch,
	type InsertAuditEventParams,
} from "@tedix/db/queries/audit/write";
import { KERNEL_CONVERSATION_PURGE_CHUNK } from "@tedix/db/queries/kernel-conversations/purge";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
} from "@tedix/db/utils/d1-retry";
import { toJsonRecord } from "@tedix/db/utils/json";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { auditActor } from "../rpc/audit-helpers";
import type { BaseContext } from "../rpc/orpc";

export const PAGE_SIZE = KERNEL_CONVERSATION_PURGE_CHUNK;
const SAMPLE_LIMIT = 20;
const SOURCE = "osWorkspaces.workspaces.purgeArchived";

type StopReason = OsArchivedPurgeResult["stoppedBy"];

export class PurgeBudget {
	stoppedBy: StopReason = "finished";
	constructor(
		private units: number,
		private readonly deadline: number,
		private readonly now: () => number,
	) {}

	take(cost: number): boolean {
		if (this.stoppedBy !== "finished") return false;
		if (this.now() >= this.deadline) {
			this.stoppedBy = "time_budget";
			return false;
		}
		if (this.units < cost) {
			this.stoppedBy = "work_budget";
			return false;
		}
		this.units -= cost;
		return true;
	}
}

export class KindTally {
	examined = 0;
	eligible = 0;
	deleted = 0;
	skipped = 0;
	skippedByReason: Partial<Record<OsArchivedPurgeSkipReason, number>> = {};
	sampleIds: string[] = [];
	sampleSkipped: { id: string; reason: OsArchivedPurgeSkipReason }[] = [];
	/** Last id examined; the next page and `remaining` start after it. */
	cursor: string | undefined;
	finished = false;

	skip(id: string, reason: OsArchivedPurgeSkipReason) {
		this.examined++;
		this.cursor = id;
		this.skipped++;
		this.skippedByReason[reason] = (this.skippedByReason[reason] ?? 0) + 1;
		if (this.sampleSkipped.length < SAMPLE_LIMIT)
			this.sampleSkipped.push({ id, reason });
	}

	pass(id: string) {
		this.examined++;
		this.cursor = id;
		this.eligible++;
		if (this.sampleIds.length < SAMPLE_LIMIT) this.sampleIds.push(id);
	}

	/** An eligible item this call will not reach after all; it stays for the next call. */
	withdraw(id: string) {
		this.examined--;
		this.eligible--;
		this.sampleIds = this.sampleIds.filter((sample) => sample !== id);
	}

	/** An eligible item whose delete did not go through. */
	unpass(id: string, reason: OsArchivedPurgeSkipReason) {
		this.eligible--;
		this.sampleIds = this.sampleIds.filter((sample) => sample !== id);
		this.examined--;
		this.skip(id, reason);
	}

	result(remaining: number): OsArchivedPurgeKindResult {
		return {
			examined: this.examined,
			eligible: this.eligible,
			deleted: this.deleted,
			skipped: this.skipped,
			skippedByReason: this.skippedByReason,
			sampleIds: this.sampleIds,
			sampleSkipped: this.sampleSkipped,
			remaining,
			...(remaining > 0 && this.cursor !== undefined
				? { nextAfterId: this.cursor }
				: {}),
		};
	}
}

export interface PurgeRun {
	context: BaseContext;
	organizationId: string;
	purgeId: string;
	dryRun: boolean;
	archivedBefore: string | undefined;
	resumeAfter: Partial<Record<OsArchivedPurgeKind, string>>;
	budget: PurgeBudget;
	workspacePreferenceNamespace: string;
}

export function db(context: BaseContext) {
	return coreQueryDb(context.env);
}

export function deletionAudit(
	run: PurgeRun,
	action: string,
	resourceType: string,
	resourceIds: string[],
): InsertAuditEventParams[] {
	const actor = auditActor(run.context);
	return resourceIds.map((resourceId) => ({
		organizationId: run.organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action,
		resourceType,
		resourceId,
		metadata: toJsonRecord({
			...actor.actorMetadata,
			source: SOURCE,
			purgeId: run.purgeId,
			hardDeleted: true,
		}),
		ipAddress: run.context.headers.get("CF-Connecting-IP"),
		userAgent: run.context.headers.get("User-Agent"),
	}));
}

export async function recordDeletions(
	run: PurgeRun,
	action: string,
	resourceType: string,
	resourceIds: string[],
) {
	if (resourceIds.length === 0) return;
	try {
		await insertAuditEventsBatch(
			run.context.db,
			deletionAudit(run, action, resourceType, resourceIds),
		);
	} catch (error) {
		// The deletes already committed; a lost receipt must not report failure.
		console.error(`[OsArchivedPurge] Lost ${action} audit rows`, {
			purgeId: run.purgeId,
			count: resourceIds.length,
			exception: safeExceptionTopology(error),
		});
	}
}

/** A database that is overloaded or briefly unreachable; the next run retries. */
export function isDatabaseBusy(error: unknown): boolean {
	return error instanceof D1ReadTimeoutError || isTransientD1ReadError(error);
}

/**
 * Waits for a chunk of items checked at once. Items finish out of order, so
 * the next page starts after the whole chunk. When the database is busy the
 * run stops and the chunk is examined again next run; anything already
 * deleted is gone and simply not found again.
 */
export async function settleChunk(
	run: PurgeRun,
	tally: KindTally,
	ids: string[],
	pending: Promise<void>[],
): Promise<boolean> {
	const before = tally.cursor;
	const failure = (await Promise.allSettled(pending)).find(
		(outcome): outcome is PromiseRejectedResult =>
			outcome.status === "rejected",
	);
	if (failure) {
		if (!isDatabaseBusy(failure.reason)) throw failure.reason;
		tally.cursor = before;
		run.budget.stoppedBy = "database_busy";
		return true;
	}
	if (ids.length > 0) tally.cursor = ids[ids.length - 1];
	return false;
}

export async function canSee(check: () => Promise<void>): Promise<boolean> {
	try {
		await check();
		return true;
	} catch {
		return false;
	}
}
