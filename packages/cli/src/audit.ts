import { writeFile } from "node:fs/promises";
import {
	AUDIT_EXPORT_DEFAULT_LIMIT,
	AUDIT_EXPORT_FORMATS,
	AUDIT_EXPORT_MAX_LIMIT,
	AUDIT_EXPORT_ATTRIBUTION_KEYS,
	AUDIT_EXPORT_TRUNCATED_MARKER,
} from "@tedix/api-contract/schemas/audit";
import { sheetCsvText } from "@tedix/api-contract/utils/sheet-csv";
import { errorText } from "./format";
import {
	readGatewayProjection,
	type GatewayProjectionClient,
} from "./gateway-projection";

export interface AuditFilterOptions {
	actorId?: string;
	action?: string;
	resourceType?: string;
	resourceId?: string;
	since?: string;
	until?: string;
	resource?: string;
	subject?: string;
}

export interface AuditContext {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
	limit?: number;
	cursor?: string;
	audit?: AuditFilterOptions & { format?: string; out?: string };
}

const SEARCH_MAX_LIMIT = 100;
const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_ROW_FIELDS = [
	"id",
	"timestamp",
	"actorId",
	"actorType",
	"action",
	"resourceType",
	"resourceId",
] as const;

export function auditUsage(): string {
	return [
		"tedix audit — search, export and read your organization's audit events and change records",
		"",
		"  tedix audit search [filters] [--limit <1-100>] [--cursor <c>] [--json]",
		"        One page of events, newest first. When more events match, the",
		"        page ends with its nextCursor; pass it as --cursor for the next page.",
		"  tedix audit export [filters] [--format csv|jsonl] [--limit <1-10000>] [-o <file>]",
		"        Collect matching events (default csv, 5000 rows, newest first) to",
		"        stdout or a file. A capped export that left events out says so",
		"        on stderr; narrow the filters for the rest.",
		"",
		"  tedix audit changes [--since <t>] [--until <t>] [--resource <r>] [--actor <id>]",
		"        [--subject <work item id>] [--limit <1-200>] [--cursor <n>] [--json]",
		"        Gateway change records (tool calls, allowed or refused), oldest first.",
		"        Default range is the last 30 days. Owners and admins only.",
		"  tedix audit change <id> [--since <t>] [--until <t>] [--json]",
		"        One change record, found in the same range (default last 30 days).",
		"",
		"Filters: --actor <id>  --action <name>  --resource-type <type>",
		"         --resource-id <id>  --since <YYYY-MM-DD|ISO time>  --until <same>",
		"Needs the mcp:observe.read scope.",
	].join("\n");
}

function isoTime(flag: string, value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const text = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
	const time = new Date(text);
	if (Number.isNaN(time.getTime())) {
		throw new Error(`${flag} must be a date (YYYY-MM-DD) or an ISO time`);
	}
	return time.toISOString();
}

function filters(options: AuditFilterOptions | undefined) {
	const audit = options ?? {};
	return {
		...(audit.actorId ? { actorId: audit.actorId } : {}),
		...(audit.action ? { action: audit.action } : {}),
		...(audit.resourceType ? { resourceType: audit.resourceType } : {}),
		...(audit.resourceId ? { resourceId: audit.resourceId } : {}),
		...(audit.since ? { startDate: isoTime("--since", audit.since) } : {}),
		...(audit.until ? { endDate: isoTime("--until", audit.until) } : {}),
	};
}

function checkLimit(limit: number | undefined, max: number): void {
	if (limit !== undefined && (limit < 1 || limit > max)) {
		throw new Error(`--limit must be an integer from 1 to ${max}`);
	}
}

interface AuditRow {
	id?: string;
	timestamp?: string;
	actorId?: string;
	actorType?: string;
	action?: string;
	resourceType?: string;
	resourceId?: string | null;
}

interface AuditPage {
	data?: AuditRow[];
	pagination?: { nextCursor?: string | null; hasMore?: boolean };
}

function renderRows(rows: AuditRow[]): string {
	if (rows.length === 0) return "No audit events.";
	const header = ["time", "actor", "action", "resource"];
	const body = rows.map((row) => [
		row.timestamp ?? "-",
		row.actorId ? `${row.actorType ?? "?"}:${row.actorId}` : "-",
		row.action ?? "-",
		row.resourceType
			? `${row.resourceType}${row.resourceId ? `:${row.resourceId}` : ""}`
			: "-",
	]);
	const widths = header.map((h, i) =>
		Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)),
	);
	const line = (cols: string[]) =>
		cols
			.map((c, i) => c.padEnd(widths[i] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...body.map(line)].join("\n");
}

type AuditEvent = Record<string, unknown> & { id?: string };

const CSV_BASE_COLUMNS = [
	"timestamp",
	"id",
	"actorType",
	"actorId",
	"action",
	"resourceType",
	"resourceId",
] as const;

function cell(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	return typeof value === "string" ? value : JSON.stringify(value);
}

function metadataOf(event: AuditEvent): Record<string, unknown> | null {
	const { metadata } = event;
	return metadata && typeof metadata === "object" && !Array.isArray(metadata)
		? (metadata as Record<string, unknown>)
		: null;
}

/** The same columns `GET /audit/export` writes, so both exports read alike. */
export function auditEventsCsv(events: AuditEvent[]): string {
	const attribution = AUDIT_EXPORT_ATTRIBUTION_KEYS.filter((key) =>
		events.some((event) => metadataOf(event)?.[key] != null),
	);
	return sheetCsvText([
		[...CSV_BASE_COLUMNS, ...attribution, "metadata"],
		...events.map((event) => [
			...CSV_BASE_COLUMNS.map((column) => cell(event[column])),
			...attribution.map((key) => cell(metadataOf(event)?.[key])),
			cell(event.metadata),
		]),
	]);
}

/**
 * Collect up to `limit` events by following the search cursor. The gateway
 * cannot return `audit.export_audit`'s file, so the export is built here from
 * the same events. Truncated means more events matched past the limit.
 */
async function collectEvents(
	client: GatewayProjectionClient,
	base: Record<string, unknown>,
	limit: number,
): Promise<{ events: AuditEvent[]; truncated: boolean }> {
	const events: AuditEvent[] = [];
	const seen = new Set<string>();
	let cursor: string | undefined;
	for (;;) {
		const page = (await readGatewayProjection(client, "audit.search_audit", {
			...base,
			limit: Math.min(SEARCH_MAX_LIMIT, limit - events.length),
			...(cursor ? { cursor } : {}),
		})) as AuditPage;
		for (const event of page?.data ?? []) {
			const id = String((event as AuditEvent).id);
			if (seen.has(id)) continue;
			seen.add(id);
			events.push(event as AuditEvent);
		}
		cursor = page?.pagination?.nextCursor ?? undefined;
		if (!cursor) return { events, truncated: false };
		if (events.length >= limit) return { events, truncated: true };
	}
}

const CHANGE_DEFAULT_DAYS = 30;
const CHANGE_PAGE_LIMIT = 200;

interface ChangeRecordRow {
	id?: string;
	sequence?: number;
	recordedAt?: string;
	resource?: string;
	operation?: string;
	actor?: { id?: string; kind?: string };
	decision?: { verdict?: string; gate?: string; reason?: string };
}

interface ChangePage {
	count?: number;
	records?: ChangeRecordRow[];
	nextAfterSequence?: number | null;
	archivedBefore?: string;
}

function changeRange(audit: AuditFilterOptions | undefined) {
	const until = isoTime("--until", audit?.until) ?? new Date().toISOString();
	const from =
		isoTime("--since", audit?.since) ??
		new Date(
			new Date(until).getTime() - CHANGE_DEFAULT_DAYS * 86_400_000,
		).toISOString();
	return { from, until };
}

function renderChange(row: ChangeRecordRow): string {
	return [
		`id        ${row.id ?? "-"}`,
		`sequence  ${row.sequence ?? "-"}`,
		`recorded  ${row.recordedAt ?? "-"}`,
		`resource  ${row.resource ?? "-"}`,
		`operation ${row.operation ?? "-"}`,
		`actor     ${row.actor ? `${row.actor.kind ?? "?"}:${row.actor.id ?? "?"}` : "-"}`,
		`decision  ${row.decision ? `${row.decision.verdict ?? "?"} (${row.decision.gate ?? "?"}): ${row.decision.reason ?? ""}` : "-"}`,
	].join("\n");
}

function renderChanges(rows: ChangeRecordRow[]): string {
	if (rows.length === 0) return "No change records.";
	const header = [
		"seq",
		"recorded",
		"actor",
		"resource",
		"operation",
		"decision",
	];
	const body = rows.map((row) => [
		String(row.sequence ?? "-"),
		row.recordedAt ?? "-",
		row.actor ? `${row.actor.kind ?? "?"}:${row.actor.id ?? "?"}` : "-",
		row.resource ?? "-",
		row.operation ?? "-",
		row.decision?.verdict ?? "-",
	]);
	const widths = header.map((h, i) =>
		Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)),
	);
	const line = (cols: string[]) =>
		cols
			.map((c, i) => c.padEnd(widths[i] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...body.map(line)].join("\n");
}

/** Say plainly that change records are owner/admin only; keep other errors as they are. */
function changeErrorText(error: unknown): string {
	const text = errorText(error);
	return /owner or admin|forbidden|not authori[sz]ed|permission/i.test(text)
		? `Change records are only readable by an organization owner or admin. ${text}`
		: text;
}

async function readChangePage(
	client: GatewayProjectionClient,
	input: Record<string, unknown>,
): Promise<ChangePage> {
	return (await readGatewayProjection(
		client,
		"audit.list_gateway_change_records",
		input,
	)) as ChangePage;
}

async function runChangeCommand(
	ctx: AuditContext,
	verb: "changes" | "change",
	id: string | undefined,
): Promise<number> {
	try {
		const range = changeRange(ctx.audit);
		if (verb === "change") {
			if (!id) throw new Error("Usage: tedix audit change <id>");
			let afterSequence: number | undefined;
			for (;;) {
				const page = await readChangePage(ctx.client, {
					...range,
					limit: CHANGE_PAGE_LIMIT,
					...(afterSequence !== undefined ? { afterSequence } : {}),
				});
				const hit = page.records?.find((row) => row.id === id);
				if (hit) {
					console.log(
						ctx.json ? JSON.stringify(hit, null, 2) : renderChange(hit),
					);
					return 0;
				}
				if (page.nextAfterSequence == null) break;
				afterSequence = page.nextAfterSequence;
			}
			throw new Error(
				`No change record ${id} between ${range.from} and ${range.until}. Widen --since/--until; records older than 30 days are archived.`,
			);
		}
		checkLimit(ctx.limit, CHANGE_PAGE_LIMIT);
		let afterSequence: number | undefined;
		if (ctx.cursor !== undefined) {
			afterSequence = Number(ctx.cursor);
			if (!Number.isInteger(afterSequence) || afterSequence < 0) {
				throw new Error(
					"--cursor must be the sequence number printed by a previous page",
				);
			}
		}
		const audit = ctx.audit ?? {};
		const page = await readChangePage(ctx.client, {
			...range,
			limit: ctx.limit ?? 100,
			...(afterSequence !== undefined ? { afterSequence } : {}),
			...(audit.resource ? { resource: audit.resource } : {}),
			...(audit.actorId ? { actorId: audit.actorId } : {}),
			...(audit.subject ? { subjectId: audit.subject } : {}),
		});
		if (ctx.json) {
			console.log(JSON.stringify(page, null, 2));
			return 0;
		}
		console.log(renderChanges(page.records ?? []));
		if (page.archivedBefore) {
			console.log(
				`\nRecords before ${page.archivedBefore} are archived and not listed here.`,
			);
		}
		if (page.nextAfterSequence != null) {
			console.log(`\nMore records: --cursor ${page.nextAfterSequence}`);
		}
		return 0;
	} catch (error) {
		console.error(changeErrorText(error));
		return 1;
	}
}

export async function runAuditCommand(ctx: AuditContext): Promise<number> {
	const [verb, ...rest] = ctx.positionals;
	if (verb === "changes" && rest.length === 0) {
		return runChangeCommand(ctx, "changes", undefined);
	}
	if (verb === "change" && rest.length === 1) {
		return runChangeCommand(ctx, "change", rest[0]);
	}
	try {
		if (rest.length > 0) throw new Error(`Unexpected argument: ${rest[0]}`);
		if (verb === "search") {
			checkLimit(ctx.limit, SEARCH_MAX_LIMIT);
			const input = {
				...filters(ctx.audit),
				limit: ctx.limit ?? SEARCH_DEFAULT_LIMIT,
				...(ctx.cursor ? { cursor: ctx.cursor } : {}),
			};
			const page = (await readGatewayProjection(
				ctx.client,
				"audit.search_audit",
				input,
				ctx.json ? undefined : SEARCH_ROW_FIELDS,
			)) as AuditPage;
			if (ctx.json) {
				console.log(JSON.stringify(page, null, 2));
				return 0;
			}
			console.log(renderRows(Array.isArray(page?.data) ? page.data : []));
			const next = page?.pagination?.nextCursor;
			if (next) console.log(`\nMore events: --cursor ${next}`);
			return 0;
		}
		if (verb === "export") {
			checkLimit(ctx.limit, AUDIT_EXPORT_MAX_LIMIT);
			const format = ctx.audit?.format ?? "csv";
			if (!(AUDIT_EXPORT_FORMATS as readonly string[]).includes(format)) {
				throw new Error(
					`--format must be one of ${AUDIT_EXPORT_FORMATS.join(", ")}`,
				);
			}
			const limit = ctx.limit ?? AUDIT_EXPORT_DEFAULT_LIMIT;
			const { events, truncated } = await collectEvents(
				ctx.client,
				filters(ctx.audit),
				limit,
			);
			const content =
				format === "jsonl"
					? events.map((event) => `${JSON.stringify(event)}\n`).join("") +
						(truncated
							? `${JSON.stringify({ [AUDIT_EXPORT_TRUNCATED_MARKER]: { truncated: true, events: events.length, limit } })}\n`
							: "")
					: auditEventsCsv(events);
			if (ctx.audit?.out) {
				await writeFile(ctx.audit.out, content);
				console.error(`Wrote ${content.length} bytes to ${ctx.audit.out}`);
			} else {
				process.stdout.write(content);
			}
			if (truncated) {
				console.error(
					`Export truncated at --limit ${limit} (${events.length} rows exported); more events match. Narrow the filters (--since, --until, --action, --resource-type) to read the rest.`,
				);
			}
			return 0;
		}
		console.error(auditUsage());
		return 2;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
