/**
 * MCP telemetry archive lines.
 *
 * `audit.createTelemetryBatch` and `audit.createEvent` emit each MCP execution
 * event as one bounded `mcp.telemetry` console line; Workers Logpush delivers
 * those lines to the R2 archive. No audit-store write happens for telemetry.
 */

import type { AuditActorType } from "@tedix/api-contract/schemas/audit";
import type { JsonValue } from "@tedix/api-contract/schemas/common";

interface McpTelemetryEvent {
	id: string;
	actorId: string;
	actorType: AuditActorType;
	action: string;
	resourceType: string;
	resourceId?: string;
	metadata?: Record<string, JsonValue>;
	occurredAt: string;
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
	events: readonly McpTelemetryEvent[],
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
