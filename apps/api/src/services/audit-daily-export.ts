/**
 * Daily audit export to each organization's storage (decision 5c5512a5).
 *
 * Audit events stay 90 days in D1. Before they age out, daily D1 retention
 * writes each finished UTC day to R2 as gzip JSON Lines, at most
 * AUDIT_DAILY_EXPORT_PART_ROWS events per object:
 *
 *   audit-exports/v1/<organizationId>/<YYYY-MM-DD>/<HH>.jsonl.gz
 *   audit-exports/v1/<organizationId>/<YYYY-MM-DD>/<HH>-2.jsonl.gz, etc.
 *
 * Each line is the event exactly as `GET /audit/export?format=jsonl` returns
 * it. Objects are kept indefinitely; this export never deletes history.
 *
 * A part's metadata records the cursor for the next part, if any.
 * Existing objects without a cursor finish the hour. Interrupted runs resume
 * from the last stored part, and the last
 * `AUDIT_DAILY_EXPORT_BACKFILL_DAYS` days are retried each run.
 */

import type { DbClient } from "@tedix/db/client";
import { readAuditDailyExportPage } from "@tedix/db/queries/audit/search";
import { listOrganizations } from "@tedix/db/queries/organizations/records";
import { toAuditEventOutput } from "../lib/audit-event-output";
import { fencedOrganizationBucket } from "./organization-storage-write";

export const AUDIT_DAILY_EXPORT_PREFIX = "audit-exports/v1/";
/** Finished days retried each run, so a missed night is filled in. */
export const AUDIT_DAILY_EXPORT_BACKFILL_DAYS = 7;
export const AUDIT_DAILY_EXPORT_PART_ROWS = 1000;
/** Organizations read per listing page. */
const ORGANIZATION_PAGE = 50;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface AuditDailyExportResult {
	organizations: number;
	objectsWritten: number;
	eventsWritten: number;
	objectsDeleted: number;
	stoppedBy: "done" | "time_budget";
	errors: number;
}

function utcDay(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

export function auditDailyExportKey(
	organizationId: string,
	hourStartMs: number,
	part = 1,
): string {
	const iso = new Date(hourStartMs).toISOString();
	const suffix = part === 1 ? "" : `-${part}`;
	return `${AUDIT_DAILY_EXPORT_PREFIX}${organizationId}/${iso.slice(0, 10)}/${iso.slice(11, 13)}${suffix}.jsonl.gz`;
}

async function gzipLines(lines: string[]): Promise<Uint8Array> {
	const stream = new Blob(lines)
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function exportOrganizationHour(params: {
	db: DbClient;
	bucket: R2Bucket;
	organizationId: string;
	hourStartMs: number;
	result: AuditDailyExportResult;
	outOfTime: () => boolean;
}): Promise<void> {
	const { db, bucket, organizationId, hourStartMs, result } = params;
	const startDate = new Date(hourStartMs).toISOString();
	const endDate = new Date(hourStartMs + HOUR_MS - 1).toISOString();
	let cursor: { timestamp: string; id: string } | undefined;
	for (let part = 1; !params.outOfTime(); part += 1) {
		const key = auditDailyExportKey(organizationId, hourStartMs, part);
		const existing = await bucket.head(key);
		if (existing) {
			const { nextTimestamp, nextId } = existing.customMetadata ?? {};
			if (nextTimestamp === undefined || nextId === undefined) return;
			cursor = { timestamp: nextTimestamp, id: nextId };
			continue;
		}
		const rows = await readAuditDailyExportPage(db, {
			organizationId,
			startDate,
			endDate,
			cursor,
			limit: AUDIT_DAILY_EXPORT_PART_ROWS + 1,
		});
		if (rows.length === 0) return;
		const hasMore = rows.length > AUDIT_DAILY_EXPORT_PART_ROWS;
		if (hasMore) rows.pop();
		const last = rows[rows.length - 1]!;
		cursor = {
			timestamp: new Date(
				Math.floor(last.timestamp.getTime() / 1000) * 1000,
			).toISOString(),
			id: last.id,
		};
		const lines = rows.map(
			(row) => `${JSON.stringify(toAuditEventOutput(row))}\n`,
		);
		const body = await gzipLines(lines);
		const stored = await bucket.put(key, body, {
			onlyIf: { etagDoesNotMatch: "*" },
			httpMetadata: {
				contentType: "application/x-ndjson",
				contentEncoding: "gzip",
			},
			customMetadata: {
				organizationId,
				events: String(lines.length),
				exportedAt: new Date().toISOString(),
				...(hasMore && { nextTimestamp: cursor.timestamp, nextId: cursor.id }),
			},
		});
		if (!stored || stored.size !== body.byteLength)
			throw new Error(`audit export object not confirmed: ${key}`);
		result.objectsWritten += 1;
		result.eventsWritten += lines.length;
		if (!hasMore) return;
	}
}

/**
 * Export every organization's finished days not yet exported (newest last
 * `AUDIT_DAILY_EXPORT_BACKFILL_DAYS`). Existing objects stay indefinitely.
 * Stops cleanly at `budgetMs`; the next run resumes from what exists.
 */
export async function runAuditDailyExport(params: {
	db: DbClient;
	bucket: R2Bucket;
	now: Date;
	budgetMs: number;
	clock?: () => number;
}): Promise<AuditDailyExportResult> {
	const clock = params.clock ?? Date.now;
	const deadline = clock() + params.budgetMs;
	const outOfTime = () => clock() >= deadline;
	const todayStartMs = Date.parse(`${utcDay(params.now.getTime())}T00:00:00Z`);
	const result: AuditDailyExportResult = {
		organizations: 0,
		objectsWritten: 0,
		eventsWritten: 0,
		objectsDeleted: 0,
		stoppedBy: "done",
		errors: 0,
	};
	for (let offset = 0; ; offset += ORGANIZATION_PAGE) {
		const organizations = await listOrganizations(params.db, {
			limit: ORGANIZATION_PAGE,
			offset,
		});
		for (const organization of organizations) {
			if (outOfTime()) {
				result.stoppedBy = "time_budget";
				return result;
			}
			result.organizations += 1;
			const bucket = fencedOrganizationBucket(params.bucket, organization.id);
			let dayStartMs = todayStartMs - AUDIT_DAILY_EXPORT_BACKFILL_DAYS * DAY_MS;
			let hour: number | null = null;
			try {
				for (
					;
					dayStartMs < todayStartMs && !outOfTime();
					dayStartMs += DAY_MS
				) {
					hour = null;
					const [first] = await readAuditDailyExportPage(params.db, {
						organizationId: organization.id,
						startDate: new Date(dayStartMs).toISOString(),
						endDate: new Date(dayStartMs + DAY_MS - 1).toISOString(),
						limit: 1,
					});
					if (!first) continue;
					for (hour = 0; hour < 24 && !outOfTime(); hour += 1)
						await exportOrganizationHour({
							db: params.db,
							bucket,
							organizationId: organization.id,
							hourStartMs: dayStartMs + hour * HOUR_MS,
							result,
							outOfTime,
						});
				}
			} catch (error) {
				result.errors += 1;
				console.warn(
					JSON.stringify({
						event: "audit.daily_export.organization_failed",
						organizationId: organization.id,
						day: utcDay(dayStartMs),
						hour,
						error: error instanceof Error ? error.name : "unknown",
					}),
				);
			}
		}
		if (organizations.length < ORGANIZATION_PAGE) break;
	}
	if (outOfTime()) result.stoppedBy = "time_budget";
	return result;
}
