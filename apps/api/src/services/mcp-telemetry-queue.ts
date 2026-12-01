/**
 * MCP telemetry archive lines and the `mcp_telemetry_batch` drain path on the
 * shared `AUTOMATION_EVENTS` queue.
 *
 * `audit.createTelemetryBatch` and `audit.createEvent` emit each MCP execution
 * event as one bounded `mcp.telemetry` console line; Workers Logpush delivers
 * those lines to the R2 archive. No audit-store write happens for telemetry
 * anymore: the queue producer and the `insertMcpAuditEventsBatch` LOGS_DB
 * write were removed once the archive went live (Work 865c00f2). The consumer
 * branch stays so messages queued before the cutover still emit their lines
 * instead of retrying a write that no longer exists.
 */

import * as z from "zod";
import { AuditActorTypeSchema } from "@tedix/api-contract/schemas/audit";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";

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
 * Drain one queued batch by emitting its archive lines. The producing handler
 * already emitted the same lines before enqueueing, so a redelivery can repeat
 * a line; the event id lets archive readers dedupe.
 */
export async function processMcpTelemetryBatch(
	batch: McpTelemetryBatchQueue,
): Promise<void> {
	await emitMcpTelemetryLines(batch.organizationId, batch.events);
}

/**
 * Operational metadata keys copied into the `mcp.telemetry` log line. Tool
 * arguments, results and every other key stay out of logs; `bodyKey` and
 * `bodyBytes` are the R2 spill pointer when metadata was too large to inline.
 */
export const MCP_TELEMETRY_LOG_METADATA_KEYS = [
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

export async function hashTelemetryActor(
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
