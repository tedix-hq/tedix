import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { unixTime } from "../core-store/dialect";
import {
	tediApprovalRequests as schemaTediApprovalRequests,
	type TediApprovalRequest,
} from "../schema/approvals";
import { chatDispatchIdempotency as schemaChatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import {
	kernelRuntimeRuns as schemaKernelRuntimeRuns,
	type KernelRuntimeRun,
} from "../schema/kernel-runtime-runs";
import { kernelWakeQueue as schemaKernelWakeQueue } from "../schema/kernel-child-run-coordination";
import { tediArtifacts as schemaTediArtifacts } from "../schema/tedi-artifacts";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { normalizeStoredJsonText } from "../utils/json";
import { prefixedColumns } from "../utils/select";
import {
	runtimeRowsBefore,
	type TediRuntimeEventCursor,
} from "./tedi-runtime-event-writes";

export type TediArtifactRow = typeof schemaTediArtifacts.$inferSelect;
export type TediArtifactInsert = typeof schemaTediArtifacts.$inferInsert;
export class TediArtifactOwnershipConflictError extends Error {
	constructor(readonly artifactId: string) {
		super(`Artifact ${artifactId} is owned by another tedi`);
		this.name = "TediArtifactOwnershipConflictError";
	}
}
export type TediApprovalRequestRow = TediApprovalRequest;
export type KernelRuntimeRunRow = KernelRuntimeRun;

export async function enqueueKernelChildWake(
	db: DbClient,
	input: typeof schemaKernelWakeQueue.$inferInsert,
): Promise<void> {
	const kernelWakeQueue = coreTable(db, schemaKernelWakeQueue);
	await db
		.insert(kernelWakeQueue)
		.values(input)
		.onConflictDoNothing({ target: kernelWakeQueue.id });
}

export async function getMappedDispatchRunId(
	db: DbClient,
	input: { tediId: string; idempotencyKey: string },
): Promise<string | null> {
	const chatDispatchIdempotency = coreTable(db, schemaChatDispatchIdempotency);
	const [mapping] = await db
		.select({ runId: chatDispatchIdempotency.runId })
		.from(chatDispatchIdempotency)
		.where(
			and(
				eq(chatDispatchIdempotency.tediId, input.tediId),
				eq(chatDispatchIdempotency.idempotencyKey, input.idempotencyKey),
			),
		)
		.limit(1);
	return mapping?.runId ?? null;
}

export async function listTediApprovalRequests(
	db: DbClient,
	input: {
		tediId: string;
		organizationId: string;
		status: TediApprovalRequestRow["status"];
		before?: TediRuntimeEventCursor | string;
		limit: number;
	},
): Promise<TediApprovalRequestRow[]> {
	const tediApprovalRequests = coreTable(db, schemaTediApprovalRequests);
	return db
		.select(prefixedColumns(tediApprovalRequests, "approval"))
		.from(tediApprovalRequests)
		.where(
			and(
				eq(tediApprovalRequests.tediId, input.tediId),
				eq(tediApprovalRequests.orgId, input.organizationId),
				eq(tediApprovalRequests.status, input.status),
				runtimeRowsBefore(tediApprovalRequests, input.before),
			),
		)
		.orderBy(
			desc(tediApprovalRequests.createdAt),
			desc(tediApprovalRequests.id),
		)
		.limit(input.limit);
}

export async function listRecentKernelRunsForOrganization(
	db: DbClient,
	input: { organizationId: string; limit: number },
): Promise<KernelRuntimeRunRow[]> {
	const kernelRuntimeRuns = coreTable(db, schemaKernelRuntimeRuns);
	return db
		.select(prefixedColumns(kernelRuntimeRuns, "run"))
		.from(kernelRuntimeRuns)
		.where(eq(kernelRuntimeRuns.organizationId, input.organizationId))
		.orderBy(desc(kernelRuntimeRuns.updatedAt))
		.limit(input.limit);
}

export async function listTediArtifacts(
	db: DbClient,
	input: {
		tediId: string;
		conversationId?: string;
		runId?: string;
		messageId?: string;
		kind?: TediArtifactRow["kind"];
		name?: string;
		before?: TediRuntimeEventCursor | string;
		limit: number;
	} & TenantScope,
): Promise<TediArtifactRow[]> {
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	input = { ...input, ...normalizeTenantScope(input) };
	const conditions = [
		eq(tediArtifacts.organizationId, input.organizationId),
		eq(tediArtifacts.tediId, input.tediId),
		...(input.name ? [eq(tediArtifacts.name, input.name)] : []),
		...(input.conversationId
			? [eq(tediArtifacts.conversationId, input.conversationId)]
			: []),
		...(input.runId ? [eq(tediArtifacts.runId, input.runId)] : []),
		...(input.messageId ? [eq(tediArtifacts.messageId, input.messageId)] : []),
		...(input.kind ? [eq(tediArtifacts.kind, input.kind)] : []),
		runtimeRowsBefore(tediArtifacts, input.before),
	];
	return db
		.select()
		.from(tediArtifacts)
		.where(and(...conditions))
		.orderBy(desc(tediArtifacts.createdAt), desc(tediArtifacts.id))
		.limit(input.limit);
}

/**
 * Create the immutable identity/content/provenance claim before publishing R2
 * bytes. Retries may read the identical claim, but can never rewrite or
 * downgrade it.
 */
export async function claimTediArtifact(
	db: DbClient,
	input: TediArtifactInsert & TenantScope,
): Promise<{ artifact: TediArtifactRow; created: boolean }> {
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	input = { ...input, ...normalizeTenantScope(input) };
	const [created] = await db
		.insert(tediArtifacts)
		.values({
			...input,
			createdAt: input.createdAt ?? new Date().toISOString(),
		})
		.onConflictDoNothing({ target: tediArtifacts.id })
		.returning();
	if (created) return { artifact: created, created: true };
	const existing = await getTediArtifact(db, {
		...normalizeTenantScope(input),
		artifactId: input.id,
	});
	if (
		!existing ||
		existing.tediId !== input.tediId ||
		existing.conversationId !== (input.conversationId ?? null) ||
		existing.runId !== (input.runId ?? null) ||
		existing.messageId !== (input.messageId ?? null) ||
		existing.kind !== input.kind ||
		existing.name !== input.name ||
		existing.mimeType !== (input.mimeType ?? null) ||
		existing.uri !== input.uri ||
		existing.sizeBytes !== (input.sizeBytes ?? null) ||
		normalizeStoredJsonText(JSON.stringify(existing.metadata ?? null)) !==
			normalizeStoredJsonText(JSON.stringify(input.metadata ?? null)) ||
		existing.contentDigest !== input.contentDigest ||
		existing.accessClassification !== input.accessClassification ||
		existing.producerExecutionId !== (input.producerExecutionId ?? null) ||
		existing.accessEnvelope !== (input.accessEnvelope ?? null) ||
		(input.createdAt !== undefined && existing.createdAt !== input.createdAt)
	) {
		throw new TediArtifactOwnershipConflictError(input.id);
	}
	return { artifact: existing, created: false };
}

/** Publish only the exact pending immutable claim after storage verification. */
export async function markTediArtifactPublished(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		tediId: string;
		contentDigest: string | null;
	} & TenantScope,
): Promise<TediArtifactRow | null> {
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	input = { ...input, ...normalizeTenantScope(input) };
	const [published] = await db
		.update(tediArtifacts)
		.set({ publicationState: "ready" })
		.where(
			and(
				eq(tediArtifacts.id, input.id),
				eq(tediArtifacts.organizationId, input.organizationId),
				eq(tediArtifacts.tediId, input.tediId),
				input.contentDigest === null
					? isNull(tediArtifacts.contentDigest)
					: eq(tediArtifacts.contentDigest, input.contentDigest),
				eq(tediArtifacts.publicationState, "pending"),
			),
		)
		.returning();
	return published ?? null;
}

export async function getTediArtifact(
	db: DbClient,
	input: TenantScope & { tediId?: string; artifactId: string },
): Promise<TediArtifactRow | null> {
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	input = { ...input, ...normalizeTenantScope(input) };
	const ownerCondition = and(
		eq(tediArtifacts.organizationId, input.organizationId),
		input.tediId ? eq(tediArtifacts.tediId, input.tediId) : undefined,
	);
	const [row] = await db
		.select()
		.from(tediArtifacts)
		.where(and(ownerCondition, eq(tediArtifacts.id, input.artifactId)))
		.limit(1);
	return row ?? null;
}

/** Exact global-id lookup used only to fence create-only ownership claims. */
export async function getTediArtifactClaim(
	db: DbClient,
	artifactId: string,
): Promise<TediArtifactRow | null> {
	const tediArtifacts = coreTable(db, schemaTediArtifacts);
	const [row] = await db
		.select()
		.from(tediArtifacts)
		.where(eq(tediArtifacts.id, artifactId))
		.limit(1);
	return row ?? null;
}

export async function patchOldestQueuedDispatchRunId(
	db: DbClient,
	input: {
		tediId: string;
		conversationId: string;
		runId: string;
		cutoff: string;
		mappedAt: string;
	},
): Promise<number> {
	const chatDispatchIdempotency = coreTable(db, schemaChatDispatchIdempotency);
	const candidate = db
		.select({ idempotencyKey: chatDispatchIdempotency.idempotencyKey })
		.from(chatDispatchIdempotency)
		.where(
			and(
				eq(chatDispatchIdempotency.tediId, input.tediId),
				eq(chatDispatchIdempotency.conversationId, input.conversationId),
				isNull(chatDispatchIdempotency.runId),
				sql`${unixTime(db, chatDispatchIdempotency.createdAt)} > ${unixTime(db, sql`${input.cutoff}`)}`,
			),
		)
		.orderBy(chatDispatchIdempotency.createdAt)
		.limit(1);
	const patched = await db
		.update(chatDispatchIdempotency)
		.set({ runId: input.runId, mappedAt: input.mappedAt })
		.where(
			and(
				eq(chatDispatchIdempotency.idempotencyKey, candidate),
				isNull(chatDispatchIdempotency.runId),
			),
		)
		.returning({ idempotencyKey: chatDispatchIdempotency.idempotencyKey });
	return patched.length;
}
