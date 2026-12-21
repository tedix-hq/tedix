import {
	AUDIT_EXPORT_ATTRIBUTION_KEYS,
	type AuditExportFormat,
} from "@tedix/api-contract/schemas/audit";
import type { AuditEventOutput } from "../../lib/audit-event-output";

/** Rows per search page while collecting an export. */
export const AUDIT_EXPORT_PAGE_SIZE = 500;

const AUDIT_EXPORT_BASE_COLUMNS = [
	"timestamp",
	"id",
	"actorType",
	"actorId",
	"action",
	"resourceType",
	"resourceId",
] as const;

function csvCell(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
}

function metadataRecord(
	metadata: AuditEventOutput["metadata"],
): Record<string, unknown> | null {
	return metadata && typeof metadata === "object" && !Array.isArray(metadata)
		? (metadata as Record<string, unknown>)
		: null;
}

/**
 * One row per event: the fixed columns, the attribution keys present on any
 * exported event (lifted from `metadata`), then the whole `metadata` as JSON.
 * A spilled body stays the pointer it was stored as.
 */
export function auditEventsCsvRows(
	events: AuditEventOutput[],
): (string | null)[][] {
	const attribution = AUDIT_EXPORT_ATTRIBUTION_KEYS.filter((key) =>
		events.some((event) => metadataRecord(event.metadata)?.[key] != null),
	);
	return [
		[...AUDIT_EXPORT_BASE_COLUMNS, ...attribution, "metadata"],
		...events.map((event) => {
			const metadata = metadataRecord(event.metadata);
			return [
				...AUDIT_EXPORT_BASE_COLUMNS.map((column) => csvCell(event[column])),
				...attribution.map((key) => csvCell(metadata?.[key])),
				csvCell(event.metadata),
			];
		}),
	];
}

/**
 * `audit-events-<stamp>.<format>`; a capped export that left matching events
 * out says so in its name: `audit-events-<stamp>-truncated-<rows>.<format>`.
 */
export function exportFilename(
	format: AuditExportFormat,
	exportedAt: Date,
	truncatedAt?: number,
): string {
	const stamp = exportedAt
		.toISOString()
		.replace(/\.\d{3}Z$/, "Z")
		.replaceAll(":", "-");
	const suffix = truncatedAt === undefined ? "" : `-truncated-${truncatedAt}`;
	return `audit-events-${stamp}${suffix}.${format}`;
}
