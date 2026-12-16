import { open } from "node:fs/promises";
import {
	AUDIT_EXPORT_DEFAULT_LIMIT,
	AUDIT_EXPORT_FORMATS,
	AUDIT_EXPORT_MAX_LIMIT,
	AUDIT_EXPORT_ATTRIBUTION_KEYS,
	AUDIT_EXPORT_TRUNCATED_MARKER,
} from "@tedix/api-contract/schemas/audit";
import { sheetCsvText } from "@tedix/api-contract/utils/sheet-csv";
import { errorText } from "./format-trace-inspect";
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
		"  tedix audit activity [--since <24h|7d|YYYY-MM-DD|ISO time>] [--until <t>] [--actor <id>]",
		"        [--limit <1-500>] [--json]",
		"        Readable review of recent MCP activity, grouped into episodes with who",
		"        acted, on whose behalf, which tools ran and what was denied. Default 24h.",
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

const ACTIVITY_DEFAULT_SINCE = "24h";
const ACTIVITY_MAX_LIMIT = 500;

/** Accepts a relative span such as 90m, 24h or 7d, a date, or an ISO time. */
function activityTime(flag: string, value: string, now: number): string {
	const span = /^(\d+)([mhd])$/.exec(value);
	if (span) {
		const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[
			span[2] as "m" | "h" | "d"
		];
		return new Date(now - Number(span[1]) * unit).toISOString();
	}
	return isoTime(flag, value) as string;
}

interface ActivityGroup {
	title?: string;
	summary?: string;
	startedAt?: string;
	endedAt?: string;
	totalEvents?: number;
	errorEvents?: number;
	actor?: { label?: string };
	subject?: { label?: string } | null;
	agent?: { label?: string } | null;
	topTools?: { tool?: { label?: string }; count?: number; errors?: number }[];
	securityPosture?: { disposition?: string; denialReasons?: string[] };
}

interface ActivityReview {
	windowStart?: string;
	windowEnd?: string;
	totalEvents?: number;
	groups?: ActivityGroup[];
	coverage?: {
		unresolvedActorGroups?: number;
		missingSubjectGroups?: number;
		unresolvedToolGroups?: number;
		warnings?: string[];
	};
}

function renderActivity(review: ActivityReview): string {
	const groups = review.groups ?? [];
	const out = [
		`MCP activity ${review.windowStart ?? "?"} to ${review.windowEnd ?? "?"}: ${review.totalEvents ?? 0} events in ${groups.length} episodes`,
	];
	if (groups.length === 0) out.push("", "No MCP activity in this window.");
	for (const group of groups) {
		const tools = (group.topTools ?? [])
			.map(
				(t) =>
					`${t.tool?.label ?? "?"} x${t.count ?? 0}${t.errors ? ` (${t.errors} failed)` : ""}`,
			)
			.join(", ");
		const posture = group.securityPosture;
		out.push(
			"",
			group.title ?? "Activity",
			`  when     ${group.startedAt ?? "?"} to ${group.endedAt ?? "?"}`,
			`  who      ${group.actor?.label ?? "unknown"}${group.subject ? ` for ${group.subject.label}` : ""}${group.agent ? ` via ${group.agent.label}` : ""}`,
			`  events   ${group.totalEvents ?? 0}${group.errorEvents ? `, ${group.errorEvents} errors` : ""}${posture?.disposition && posture.disposition !== "executed" ? `, ${posture.disposition}` : ""}`,
		);
		if (tools) out.push(`  tools    ${tools}`);
		if (posture?.denialReasons?.length) {
			out.push(`  denied   ${posture.denialReasons.join("; ")}`);
		}
		if (group.summary) out.push(`  ${group.summary}`);
	}
	const cov = review.coverage;
	if (cov) {
		const gaps = [
			cov.unresolvedActorGroups
				? `${cov.unresolvedActorGroups} unresolved actors`
				: "",
			cov.missingSubjectGroups
				? `${cov.missingSubjectGroups} without a subject`
				: "",
			cov.unresolvedToolGroups
				? `${cov.unresolvedToolGroups} unresolved tools`
				: "",
		].filter(Boolean);
		if (gaps.length) out.push("", `Identity gaps: ${gaps.join(", ")}`);
		for (const warning of cov.warnings ?? []) out.push(`Note: ${warning}`);
	}
	return out.join("\n");
}

async function runActivityCommand(ctx: AuditContext): Promise<number> {
	try {
		checkLimit(ctx.limit, ACTIVITY_MAX_LIMIT);
		const now = Date.now();
		const audit = ctx.audit ?? {};
		const to = audit.until
			? activityTime("--until", audit.until, now)
			: undefined;
		const from = activityTime(
			"--since",
			audit.since ?? ACTIVITY_DEFAULT_SINCE,
			now,
		);
		const review = (await readGatewayProjection(
			ctx.client,
			"analytics.get_human_activity_review",
			{
				from,
				...(to ? { to } : {}),
				...(audit.actorId ? { actorId: audit.actorId } : {}),
				...(ctx.limit !== undefined ? { limit: ctx.limit } : {}),
			},
		)) as ActivityReview;
		console.log(
			ctx.json ? JSON.stringify(review, null, 2) : renderActivity(review),
		);
		return 0;
	} catch (error) {
		console.error(errorText(error));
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
	if (verb === "activity" && rest.length === 0) return runActivityCommand(ctx);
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
				// Audit events are sensitive: keep the file readable by its owner
				// only. `mode` applies only on creation, so chmod an existing file.
				const file = await open(ctx.audit.out, "w", 0o600);
				try {
					await file.chmod(0o600);
					await file.writeFile(content);
				} finally {
					await file.close();
				}
				console.error(
					`Wrote ${Buffer.byteLength(content)} bytes to ${ctx.audit.out}`,
				);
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
