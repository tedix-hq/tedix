import { AuditActorTypeSchema } from "@tedix/api-contract/schemas/audit";
import { MCP_TELEMETRY_ACTIONS } from "@tedix/db/utils/audit-telemetry";
import type { AuditEventRow } from "../lib/audit-event-output";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import {
	hashTelemetryActor,
	MCP_TELEMETRY_LOG_METADATA_KEYS,
} from "./mcp-telemetry-queue";

const DAY_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_WINDOW_MS = 15 * 60 * 1000;
const BATCH_OVERLAP_MS = 5 * 60 * 1000;
const MAX_FILES = 100;
const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 192 * 1024 * 1024;

interface ArchiveFilters {
	organizationId: string;
	startDate?: string;
	endDate?: string;
	action?: string;
	resourceType?: string;
	resourceId?: string;
	actorId?: string;
	executionId?: string;
	traceId?: string;
}

function logpushTimestamp(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
}

function parseJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function collectBatchLine(
	line: string,
	filters: ArchiveFilters,
	from: number,
	to: number,
	actorId: string | undefined,
	rows: Map<string, AuditEventRow>,
) {
	if (!line.includes("mcp.telemetry")) return;
	const trace = asRecord(parseJson(line));
	// Only the API Worker emits these audit records. Logs from the other
	// scripts in the account-wide archive are outside this trust boundary.
	if (trace?.ScriptName !== "tedix-api" || !Array.isArray(trace.Logs)) return;
	for (const log of trace.Logs) {
		const message = asRecord(log)?.Message;
		if (!Array.isArray(message) || message.length !== 1) continue;
		const event = asRecord(parseJson(message[0]));
		if (
			event?.event !== "mcp.telemetry" ||
			event.organizationId !== filters.organizationId ||
			typeof event.id !== "string" ||
			typeof event.action !== "string" ||
			!MCP_TELEMETRY_ACTIONS.has(event.action) ||
			typeof event.resourceType !== "string" ||
			typeof event.occurredAt !== "string" ||
			typeof event.actorHash !== "string" ||
			!/^[a-f0-9]{16}$/.test(event.actorHash)
		)
			continue;
		const actorType = AuditActorTypeSchema.safeParse(event.actorType);
		if (!actorType.success) continue;
		const timestampMs = Date.parse(event.occurredAt);
		const resourceId =
			event.resourceType === "mcp_tool" && typeof event.toolName === "string"
				? event.toolName
				: null;
		const archivedActorId = `hash:${event.actorHash}`;
		if (
			!Number.isFinite(timestampMs) ||
			timestampMs < from ||
			timestampMs > to ||
			(filters.action && event.action !== filters.action) ||
			(filters.resourceType && event.resourceType !== filters.resourceType) ||
			(filters.resourceId && resourceId !== filters.resourceId) ||
			(actorId && archivedActorId !== actorId) ||
			(filters.traceId !== undefined && event.traceId !== filters.traceId) ||
			(filters.executionId !== undefined &&
				event.executionId !== filters.executionId)
		)
			continue;
		const metadata: NonNullable<AuditEventRow["metadata"]> = {};
		for (const key of MCP_TELEMETRY_LOG_METADATA_KEYS) {
			const value = event[key];
			if (
				typeof value === "string" ||
				typeof value === "number" ||
				typeof value === "boolean"
			)
				metadata[key] = value;
		}
		rows.set(event.id, {
			id: event.id,
			organizationId: filters.organizationId,
			actorId: archivedActorId,
			actorType: actorType.data,
			action: event.action,
			resourceType: event.resourceType,
			resourceId,
			metadata,
			ipAddress: null,
			userAgent: null,
			timestamp: new Date(Math.floor(timestampMs / 1000) * 1000),
			traceId: typeof event.traceId === "string" ? event.traceId : null,
		});
	}
}

async function readArchive(
	bucket: Pick<R2Bucket, "get" | "list">,
	filters: ArchiveFilters,
	now: number,
): Promise<AuditEventRow[]> {
	const from = Math.max(
		now - ARCHIVE_WINDOW_MS,
		Date.parse(filters.startDate ?? "") || 0,
	);
	const to = Math.min(now, Date.parse(filters.endDate ?? "") || now);
	if (to < from) return [];

	const startAfter = logpushTimestamp(from - BATCH_OVERLAP_MS);
	const latestBatchStart = logpushTimestamp(to + BATCH_OVERLAP_MS);
	const firstDay = Math.floor((from - BATCH_OVERLAP_MS) / DAY_MS) * DAY_MS;
	const rows = new Map<string, AuditEventRow>();
	const actorId = filters.actorId
		? filters.actorId.startsWith("hash:")
			? filters.actorId
			: `hash:${await hashTelemetryActor(filters.organizationId, filters.actorId)}`
		: undefined;
	let fileCount = 0;
	let compressedBytes = 0;
	let uncompressedBytes = 0;
	for (let day = firstDay; day <= to; day += DAY_MS) {
		const prefix = `workers-trace/${logpushTimestamp(day).slice(0, 8)}/`;
		let cursor: string | undefined;
		do {
			const page = await bucket.list(
				cursor
					? { prefix, cursor }
					: { prefix, startAfter: prefix + startAfter },
			);
			const files: R2Object[] = [];
			for (const entry of page.objects) {
				if (!entry.key.endsWith(".log.gz")) continue;
				const batchStart = /^\d{8}T\d{6}Z(?=_)/.exec(
					entry.key.slice(prefix.length),
				)?.[0];
				if (batchStart && batchStart > latestBatchStart) continue;
				compressedBytes += entry.size;
				if (++fileCount > MAX_FILES || compressedBytes > MAX_COMPRESSED_BYTES)
					throw new Error("Recent MCP archive scan exceeded its object budget");
				files.push(entry);
			}
			for (let index = 0; index < files.length; index += 4) {
				await Promise.all(
					files.slice(index, index + 4).map(async (entry) => {
						const object = await bucket.get(entry.key);
						if (!object)
							throw new Error("Listed MCP archive object disappeared");
						const reader = object.body
							.pipeThrough(new DecompressionStream("gzip"))
							.getReader();
						const decoder = new TextDecoder();
						let pending = "";
						try {
							for (;;) {
								const { done, value } = await reader.read();
								if (done) break;
								uncompressedBytes += value.byteLength;
								if (uncompressedBytes > MAX_UNCOMPRESSED_BYTES)
									throw new Error(
										"Recent MCP archive scan exceeded its byte budget",
									);
								const lines = (
									pending + decoder.decode(value, { stream: true })
								).split("\n");
								pending = lines.pop() ?? "";
								for (const line of lines)
									collectBatchLine(line, filters, from, to, actorId, rows);
							}
							collectBatchLine(
								pending + decoder.decode(),
								filters,
								from,
								to,
								actorId,
								rows,
							);
						} finally {
							await reader.cancel();
						}
					}),
				);
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
	return [...rows.values()];
}

/** Read the recent window of delivered Logpush events. Historical rows use D1. */
export async function readRecentMcpTelemetry(
	env: CloudflareEnv,
	filters: ArchiveFilters,
): Promise<AuditEventRow[]> {
	if (
		!env.MCP_TELEMETRY_ARCHIVE ||
		(filters.action && !MCP_TELEMETRY_ACTIONS.has(filters.action))
	)
		return [];
	try {
		return await readArchive(env.MCP_TELEMETRY_ARCHIVE, filters, Date.now());
	} catch (error) {
		console.error("mcp.telemetry_archive.read_failed", {
			exception: safeExceptionTopology(error),
		});
		return [];
	}
}
