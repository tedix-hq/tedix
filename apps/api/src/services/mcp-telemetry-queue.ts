/**
 * MCP telemetry burst-write queue — the `mcp_telemetry_batch` kind on the
 * shared `AUTOMATION_EVENTS` queue.
 *
 * `audit.createTelemetryBatch` used to write every buffered MCP execution
 * event to the audit store inside the request. Under a burst that is one
 * Postgres (or LOGS_DB) write per isolate-second per organization on the
 * shared database. The handler now assigns each event its id, spills large
 * metadata to R2, and enqueues bounded messages instead; this consumer writes
 * them through `insertMcpAuditEventsBatch`, which lands them in LOGS_DB on
 * Postgres and in the delivery outbox on D1 exactly as the direct path did.
 *
 * Delivery semantics match the other private kinds in
 * `jobs/automation-events.ts`: a body that fails the schema is poison and
 * acked; a write failure retries through the queue's own redelivery, and the
 * primary-key conflict guard in `insertMcpAuditEventsBatch` makes a
 * redelivery or a producer fallback rewrite a no-op.
 */

import * as z from "zod";
import { AuditActorTypeSchema } from "@tedix/api-contract/schemas/audit";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { coreDb } from "@tedix/db/core-store/scope";
import { insertMcpAuditEventsBatch } from "@tedix/db/queries/audit";
import type { InsertAuditEventParams } from "@tedix/db/queries/audit";

/**
 * Events per queue message. The contract caps a telemetry batch at 100
 * events; after metadata spilling each inline body is at most ~4 KiB, so 20
 * events keep a message far under the queue's size limit while still
 * amortizing the consumer's per-message overhead.
 */
export const MCP_TELEMETRY_QUEUE_BATCH = 20;

const McpTelemetryQueueEventSchema = z.strictObject({
	id: z.uuid(),
	actorId: z.string(),
	actorType: AuditActorTypeSchema,
	action: z
		.string()
		.regex(
			/^mcp\.(?:(?:tool|code|prompt)\.(?:execute|error)|resource\.(?:read|error))$/,
		),
	resourceType: z.string(),
	resourceId: z.string().optional(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
	occurredAt: z.string().datetime(),
});

export const McpTelemetryBatchQueueSchema = z.strictObject({
	kind: z.literal("mcp_telemetry_batch"),
	organizationId: z.uuid(),
	events: z
		.array(McpTelemetryQueueEventSchema)
		.min(1)
		.max(MCP_TELEMETRY_QUEUE_BATCH),
});

export type McpTelemetryBatchQueue = z.infer<
	typeof McpTelemetryBatchQueueSchema
>;
export type McpTelemetryQueueEvent = z.infer<
	typeof McpTelemetryQueueEventSchema
>;

/**
 * Enqueue one telemetry batch as bounded queue messages. Throws when the
 * queue binding is absent or the send fails; the caller decides whether to
 * fall back to a direct write.
 */
export async function enqueueMcpTelemetryBatch(
	env: CloudflareEnv,
	organizationId: string,
	events: McpTelemetryQueueEvent[],
): Promise<void> {
	const queue = env.AUTOMATION_EVENTS;
	if (!queue) throw new Error("Telemetry queue unavailable");
	const messages = [];
	for (let start = 0; start < events.length; start += MCP_TELEMETRY_QUEUE_BATCH)
		messages.push({
			body: {
				kind: "mcp_telemetry_batch" as const,
				organizationId,
				events: events.slice(start, start + MCP_TELEMETRY_QUEUE_BATCH),
			},
		});
	await queue.sendBatch(messages);
}

/** Write one queued batch through the same store routing as the direct path. */
export async function processMcpTelemetryBatch(
	env: CloudflareEnv,
	batch: McpTelemetryBatchQueue,
): Promise<void> {
	const events: InsertAuditEventParams[] = batch.events.map((event) => ({
		id: event.id,
		organizationId: batch.organizationId,
		actorId: event.actorId,
		actorType: event.actorType,
		action: event.action,
		resourceType: event.resourceType,
		resourceId: event.resourceId ?? null,
		metadata: event.metadata ?? null,
		occurredAt: new Date(event.occurredAt),
	}));
	await insertMcpAuditEventsBatch(coreDb(env), events);
}
