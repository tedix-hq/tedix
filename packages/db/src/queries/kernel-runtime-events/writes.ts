import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	kernelRuntimeEvents as d1KernelRuntimeEvents,
	type KernelRuntimeEvent,
	type NewKernelRuntimeEvent,
} from "../../schema/runtime-event-ledgers";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

export class KernelRuntimeEventConflictError extends Error {
	constructor() {
		super("Kernel runtime event cause conflicts with immutable event");
		this.name = "KernelRuntimeEventConflictError";
	}
}

export async function updateKernelRuntimeEventMetadata(
	db: DbQueryClient,
	tenantScope: TenantScope,
	id: string,
	runtimeMetadata: Record<string, JsonValue>,
): Promise<void> {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const metadataTraceId = runtimeMetadata.traceId;
	await db
		.update(kernelRuntimeEvents)
		.set({
			runtimeMetadata,
			traceId: typeof metadataTraceId === "string" ? metadataTraceId : null,
		})
		.where(
			and(
				eq(kernelRuntimeEvents.organizationId, organizationId),
				eq(kernelRuntimeEvents.id, id),
			),
		);
}

function resolveEventTraceId(value: NewKernelRuntimeEvent): string | undefined {
	const metadataTraceId = value.runtimeMetadata?.traceId;
	return (
		value.traceId ??
		(typeof metadataTraceId === "string" ? metadataTraceId : undefined)
	);
}

/**
 * Unexecuted idempotent insert of a cause-less event, for `db.batch()`
 * composition. An empty `returning()` result means the id already existed;
 * the caller resolves the replay row with {@link insertKernelRuntimeEventIfAbsent}.
 * Events that bind a `causeEventId` go through
 * {@link buildInsertKernelRuntimeEventStatement}, whose INSERT…SELECT form
 * also leaves `returning()` empty when the cause row is missing.
 */
export function buildInsertKernelRuntimeEventIfAbsentStatement(
	db: DbQueryClient,
	value: NewKernelRuntimeEvent & TenantScope,
) {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	value = { ...value, ...normalizeTenantScope(value) };
	if (value.causeEventId !== undefined && value.causeEventId !== null)
		throw new Error(
			"buildInsertKernelRuntimeEventIfAbsentStatement: cause-bound events are not batch-composable",
		);
	return db
		.insert(kernelRuntimeEvents)
		.values({ ...value, traceId: resolveEventTraceId(value) })
		.onConflictDoNothing({ target: kernelRuntimeEvents.id })
		.returning();
}

/**
 * Unexecuted idempotent insert of one event, cause-bound or not. A cause-bound
 * event is an INSERT…SELECT from its cause row, so inside a `db.batch()` the
 * cause may be an earlier statement of the same batch (D1 batches run
 * sequentially in one transaction). An empty `returning()` result means EITHER
 * the id already existed OR the cause row is missing; the caller resolves which
 * with {@link insertKernelRuntimeEventIfAbsent}, which raises
 * {@link KernelRuntimeEventConflictError} for the missing-cause case.
 */
export function buildInsertKernelRuntimeEventStatement(
	db: DbQueryClient,
	value: NewKernelRuntimeEvent & TenantScope,
) {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	value = { ...value, ...normalizeTenantScope(value) };
	if (value.causeEventId === undefined || value.causeEventId === null)
		return buildInsertKernelRuntimeEventIfAbsentStatement(db, value);
	if (value.causeEventId.length === 0)
		throw new KernelRuntimeEventConflictError();
	const traceId = resolveEventTraceId(value);
	const cause =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(kernelRuntimeEvents, "cause")
			: sqliteAlias(kernelRuntimeEvents, "cause");
	return db
		.insert(kernelRuntimeEvents)
		.select(
			db
				.select({
					id: sql<string>`${value.id}`.as("id"),
					organizationId: sql<string>`${value.organizationId}`.as(
						"organization_id",
					),
					kind: sql<NewKernelRuntimeEvent["kind"]>`${value.kind}`.as("kind"),
					conversationId: sql<string>`${value.conversationId}`.as(
						"conversation_id",
					),
					runId: sql<string | null>`${value.runId ?? null}`.as("run_id"),
					messageId: sql<string | null>`${value.messageId ?? null}`.as(
						"message_id",
					),
					causeEventId: sql<string>`${cause.id}`.as("cause_event_id"),
					delegatedTediId: sql<
						string | null
					>`${value.delegatedTediId ?? null}`.as("delegated_tedi_id"),
					childRunId: sql<string | null>`${value.childRunId ?? null}`.as(
						"child_run_id",
					),
					sequence: sql<number | null>`${value.sequence ?? null}`.as(
						"sequence",
					),
					delta: sql<string | null>`${value.delta ?? null}`.as("delta"),
					payload: sql<
						NewKernelRuntimeEvent["payload"]
					>`${value.payload == null ? sql`NULL` : jsonParameter(db, value.payload)}`.as(
						"payload",
					),
					runtimeBackend: sql<
						NonNullable<NewKernelRuntimeEvent["runtimeBackend"]>
					>`${value.runtimeBackend ?? "custom"}`.as("runtime_backend"),
					runtimeExternalId: sql<
						string | null
					>`${value.runtimeExternalId ?? null}`.as("runtime_external_id"),
					runtimeExternalUrl: sql<
						string | null
					>`${value.runtimeExternalUrl ?? null}`.as("runtime_external_url"),
					runtimeMetadata: sql<
						NewKernelRuntimeEvent["runtimeMetadata"]
					>`${value.runtimeMetadata == null ? sql`NULL` : jsonParameter(db, value.runtimeMetadata)}`.as(
						"runtime_metadata",
					),
					traceId: sql<string | null>`${traceId ?? null}`.as("trace_id"),
					createdAt:
						sql<string>`${value.createdAt ?? new Date().toISOString()}`.as(
							"created_at",
						),
				})
				.from(cause)
				.where(
					and(
						eq(cause.id, value.causeEventId),
						eq(cause.organizationId, value.organizationId),
						sql`${cause.id} <> ${value.id}`,
					),
				),
		)
		.onConflictDoNothing({ target: kernelRuntimeEvents.id })
		.returning();
}

export async function insertKernelRuntimeEventIfAbsent(
	db: DbQueryClient,
	value: NewKernelRuntimeEvent & TenantScope,
): Promise<{ row: KernelRuntimeEvent | undefined; inserted: boolean }> {
	value = { ...value, ...normalizeTenantScope(value) };
	const rows: KernelRuntimeEvent[] =
		await buildInsertKernelRuntimeEventStatement(db, value);
	if (rows[0]) return { row: rows[0], inserted: true };
	return resolveReplayedKernelRuntimeEvent(db, value);
}

/**
 * Resolve an idempotent insert whose `returning()` came back empty: the
 * existing row for a replay, or a conflict when the row is missing (a
 * cause-bound insert whose cause does not exist) or belongs to another
 * organization or cause.
 */
export async function resolveReplayedKernelRuntimeEvent(
	db: DbQueryClient,
	value: NewKernelRuntimeEvent & TenantScope,
): Promise<{ row: KernelRuntimeEvent | undefined; inserted: boolean }> {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	value = { ...value, ...normalizeTenantScope(value) };
	const [existing] = await db
		.select()
		.from(kernelRuntimeEvents)
		.where(eq(kernelRuntimeEvents.id, value.id))
		.limit(1);
	if (existing && existing.organizationId !== value.organizationId)
		throw new KernelRuntimeEventConflictError();
	if (
		!existing &&
		value.causeEventId !== undefined &&
		value.causeEventId !== null
	)
		throw new KernelRuntimeEventConflictError();
	if (
		existing &&
		value.causeEventId !== undefined &&
		existing.causeEventId !== value.causeEventId
	)
		throw new KernelRuntimeEventConflictError();
	return { row: existing, inserted: false };
}
