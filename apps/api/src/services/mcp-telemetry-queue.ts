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
import type {
	InsertAuditEventParams,
	InsertMcpAuditEventsBatchResult,
} from "@tedix/db/queries/audit";
import { resolveWorkerRevision } from "../lib/safe-log-metadata";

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

export interface TelemetryBatchCorrelation {
	correlationId: string;
	eventCount: number;
	firstEventId: string;
	lastEventId: string;
}

/**
 * Deterministic opaque join key derived solely from organizationId and the
 * preassigned event UUIDs so producer and consumer logs match without mutating
 * the queue envelope or logging payload/actor content.
 */
export async function computeTelemetryBatchCorrelation(
	organizationId: string,
	eventIds: readonly string[],
): Promise<TelemetryBatchCorrelation> {
	const sorted = [...eventIds].sort();
	const canonical = `${organizationId}:${sorted.join(",")}`;
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)),
	);
	const hex = Array.from(digest.subarray(0, 12), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return {
		correlationId: `tqb_${hex}`,
		eventCount: eventIds.length,
		firstEventId: sorted[0] ?? "",
		lastEventId: sorted[sorted.length - 1] ?? "",
	};
}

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
	if (events.length === 0) return;
	const messages: { body: McpTelemetryBatchQueue }[] = [];
	for (let start = 0; start < events.length; start += MCP_TELEMETRY_QUEUE_BATCH)
		messages.push({
			body: {
				kind: "mcp_telemetry_batch" as const,
				organizationId,
				events: events.slice(start, start + MCP_TELEMETRY_QUEUE_BATCH),
			},
		});
	await queue.sendBatch(messages);
	const producerRevision = resolveWorkerRevision(env);
	const correlations = await Promise.all(
		messages.map((message) =>
			computeTelemetryBatchCorrelation(
				organizationId,
				message.body.events.map((event) => event.id),
			),
		),
	);
	for (let index = 0; index < correlations.length; index++) {
		const correlation = correlations[index]!;
		console.log(
			JSON.stringify({
				event: "mcp_telemetry_queue.sent",
				receivedKind: "mcp_telemetry_batch",
				organizationId,
				producerRevision,
				batchIndex: index,
				batchTotal: correlations.length,
				eventCount: correlation.eventCount,
				correlationId: correlation.correlationId,
				firstEventId: correlation.firstEventId,
				lastEventId: correlation.lastEventId,
			}),
		);
	}
}

/** Write one queued batch through the same store routing as the direct path. */
export async function processMcpTelemetryBatch(
	env: CloudflareEnv,
	batch: McpTelemetryBatchQueue,
): Promise<InsertMcpAuditEventsBatchResult | undefined> {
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
	return insertMcpAuditEventsBatch(coreDb(env), events);
}

/**
 * Operational metadata keys copied into the `mcp.telemetry` log line. Tool
 * arguments, results and every other key stay out of logs; `bodyKey` and
 * `bodyBytes` are the R2 spill pointer when metadata was too large to inline.
 */
const MCP_TELEMETRY_LOG_METADATA_KEYS = [
	"appId",
	"toolName",
	"durationMs",
	"errorCode",
	"executionId",
	"traceId",
	"status",
	"bodyKey",
	"bodyBytes",
] as const;

async function hashTelemetryActor(
	organizationId: string,
	actorId: string,
): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`${organizationId}:${actorId}`),
		),
	);
	return Array.from(digest.subarray(0, 8), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

/**
 * Write one `mcp.telemetry` JSON line per event for Workers Logs and the
 * Logpush archive. The actor is a per-organization hash and metadata is
 * limited to `MCP_TELEMETRY_LOG_METADATA_KEYS` scalars.
 */
export async function emitMcpTelemetryLines(
	organizationId: string,
	events: readonly McpTelemetryQueueEvent[],
): Promise<void> {
	for (const event of events) {
		const fields: Record<string, string | number | boolean> = {};
		for (const key of MCP_TELEMETRY_LOG_METADATA_KEYS) {
			const value = event.metadata?.[key];
			if (
				typeof value === "string" ||
				typeof value === "number" ||
				typeof value === "boolean"
			)
				fields[key] = value;
		}
		if (
			fields.toolName === undefined &&
			event.resourceType === "mcp_tool" &&
			event.resourceId !== undefined
		)
			fields.toolName = event.resourceId;
		console.log(
			JSON.stringify({
				event: "mcp.telemetry",
				id: event.id,
				organizationId,
				occurredAt: event.occurredAt,
				actorHash: await hashTelemetryActor(organizationId, event.actorId),
				actorType: event.actorType,
				action: event.action,
				resourceType: event.resourceType,
				...fields,
			}),
		);
	}
}
