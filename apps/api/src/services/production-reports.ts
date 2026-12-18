/**
 * The reviewed production report catalog: what each named report reads, its
 * scope, and its row and time limits. Statements live in
 * the `@tedix/db/queries/*-report(s)` and `report-explain` modules; this module adds the runtime and
 * Cloudflare inventory reads and shapes every result into aggregate rows.
 */

import {
	LEDGER_REPORT_CURSOR_LIMIT,
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportId,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreStore } from "@tedix/db/core-store/dialect";
import { explainAgentScorecardReads } from "@tedix/db/queries/report-explain";
import {
	listTediRuntimeTargetsPage,
	readRetentionBacklogReport,
} from "@tedix/db/queries/retention-backlog-report";
import { readLegacyAppMetadataReport } from "@tedix/db/queries/legacy-app-billing-reports";
import {
	countLegacyDisplayStates,
	readLegacySkillRunFallbacksReport,
} from "@tedix/db/queries/legacy-skill-display-reports";
import { readWorkLegacyShapesReport } from "@tedix/db/queries/work-legacy-shapes-report";
import { readRetiredPluginTablesReport } from "@tedix/db/queries/retired-plugin-tables-report";
import {
	countTedisWithoutRuntimeProfile,
	readLedgerTimestampCensusPage,
} from "@tedix/db/queries/tedi-storage-census";
import {
	decryptSecret,
	encryptSecret,
} from "@tedix/db/utils/secrets-encryption";
import {
	readColumnFixPreflight,
	readIdentityPreflight,
	readMemoryPreflight,
	readSettingsPolicyPreflight,
} from "@tedix/db/queries/legacy-cleanup-preflight-reports";
import { withCachedCoreRead } from "@tedix/db/core-store/cached";
import {
	listUnreservedTokenCallGroups,
	listUnreservedTokenCallOrganizations,
	readUnreservedTokenCallTotals,
	WALLET_CUTOVER_DAY,
} from "@tedix/db/queries/billing/unreserved-token-calls";
import type { BaseContext } from "../rpc/context";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";

export interface ProductionReportDefinition {
	title: string;
	description: string;
	scope: "organization" | "platform";
	source: "core_store" | "tedi_runtime" | "cloudflare_api";
	timeLimitMs: number;
	pages: boolean;
	/** Reads statements written for Postgres only. */
	postgresOnly?: boolean;
}

export interface ProductionReportRun {
	rows: ProductionReportRow[];
	complete: boolean;
	nextCursor: string | null;
	store: string | null;
}

interface RunInput {
	context: BaseContext;
	organizationId: string;
	cursor?: string;
	deadline: number;
	now: Date;
}

export const PRODUCTION_REPORTS: Readonly<
	Record<ProductionReportId, ProductionReportDefinition>
> = Object.freeze({
	retention_backlog: {
		title: "Retention backlog per table",
		description:
			"For every retention-engine table: the policy keep window, an estimate of stored rows and of rows older than the window, and the oldest stored day. Uses indexed probes and planner statistics; never counts or scans a table.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 20_000,
		pages: false,
	},
	legacy_guest_reminder_targets: {
		title: "Legacy guest reminder targets",
		description:
			"Across live tedis, counts scheduled chat reminders and those still addressed only by the older hashed caller-and-chat target (no guestReminder owner). Reads each tedi's schedule list; pages by tedi.",
		scope: "platform",
		source: "tedi_runtime",
		// Leave time for admission and the Work receipt within the 15s gateway call.
		timeLimitMs: 10_000,
		pages: true,
	},
	durable_object_inventory: {
		title: "Durable Object inventory",
		description:
			"Per Durable Object namespace in the installation's Cloudflare account: its Worker and class, the number of objects and how many hold stored data. Never returns object ids. Pages by namespace.",
		scope: "platform",
		source: "cloudflare_api",
		timeLimitMs: 10_000,
		pages: true,
	},
	legacy_ledger_timestamps: {
		title: "Conversation history with unreadable timestamps",
		description:
			"Counts messages in the primary Postgres ledger whose timestamps the runtime cannot read. Also counts possible sources of timestamps for messages reconstructed from streamed text, separately. Run every page and add the counts; older copies in other stores are outside this report.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 9_000,
		pages: true,
		postgresOnly: true,
	},
	tedis_without_runtime_profile: {
		title: "Tedis missing a runtime profile",
		description:
			"Counts tedi records in Postgres that have no saved runtime profile, including retired tedis.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 9_000,
		pages: false,
		postgresOnly: true,
	},
	agent_scorecard_query_plan: {
		title: "Agent scorecard query plans",
		description:
			"EXPLAIN (Postgres) or EXPLAIN QUERY PLAN (D1) of the scorecard's 30-day Attempt read, 24-hour Attempt read and session read, for the caller's organization. Plans the statements without running them.",
		scope: "organization",
		source: "core_store",
		timeLimitMs: 15_000,
		pages: false,
	},
	legacy_app_metadata_shapes: {
		title: "Legacy app metadata shapes",
		description:
			"Across every app: how many store metadata as a JSON string or non-JSON text, still hold old scopeSync keys (registerPath, syncPathTemplate, syncMethod) or blogConfig.language, have aggregate entries without appId, are catalog base apps without a boolean autoSync, or are OpenAPI apps with a top-level connectionLabel; and how many catalog sync logs are labelled only by a *-live file marker. One counting read per table.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 20_000,
		pages: false,
	},
	legacy_skill_run_fallbacks: {
		title: "Legacy skill run and approval fallbacks",
		description:
			"Across the installation: factory workflows still holding the template-v1 slot guard; skill runs fenced only by a REVOKED error marker or missing their skill revision (and how many of those are their skill's latest run); runtime submissions without a phase, and open skill-workflow submissions without a workflow epoch; harness versions without an organization; pending or approved owner tool approvals without a dispatch hash and repo commit approvals without a change fingerprint; whether the commitment-wake checkpoint row exists; and the tedi cron ledger's total and last-24-hour rows. One counting read per table.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	unreserved_token_calls: {
		title: "Token calls without a wallet hold",
		description:
			"Successful non-tenant token calls ingested since 2026-11-23 without a reservation or wallet hold, split into calls declared free and unexplained calls. Declared free: the admission settled externally (the organization pays the provider) or with billing disabled; the organization's own key or account paid (runner Attempts, provider tests, speech, skills, document conversion, the Bedrock meter); a document conversion Cloudflare does not charge; or a Vertex call on Tedix's credential recorded as usage evidence; or a native live-voice Gateway row with no matched execution, metered by its provider unit as evidence. Unexplained: no execution record, a missing execution record, or a managed execution whose call lost its hold. Returns totals, up to 120 groups by source, session type, provider and admission, and up to 60 organizations with the most unexplained calls.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	legacy_display_states: {
		title: "Stored rows still in a legacy display shape",
		description:
			"Across the installation, counts rows that only an old display path still handles: delegation results with the pre-2026-10-27 'Delegated tedi …' text, session-question subjects with Markdown markers, skill runs without revision evidence, artifacts without an access classification, legacy_estimate cost rows and skills with no lifecycle state. One count per state; never returns stored text.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	work_item_legacy_shapes: {
		title: "Legacy Work shapes still stored",
		description:
			"Counts of each stored Work shape that only an old writer produced and a compatibility reader still handles: retired acceptance contract claims, metadata.executor, capability blocks without a capability, unclassified Work, null Attempt expiries, legacy lane holds, undated deferrals, retired run questions, legacy evidence claim keys, uncontracted delegated children, old recurring Work priorities, and retired keys in stored blueprint revisions. Counts only; each row names the inventory ids it unblocks.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
	},
	retired_plugin_tables: {
		title: "Unused plugin tables before their drop",
		description:
			"For tedi_plugins, tedi_plugin_installs and tedi_plugin_events: per organization, the row count and a SHA-256 over its rows in id order (keys sorted, JSON parsed), so the core store's copy can be compared with an archive export before the tables are dropped. An empty table reports one row with zero rows. Returns no stored value.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 20_000,
		pages: false,
	},
	legacy_settings_policy_preflight: {
		title: "Legacy settings and policy rows before their clean-up",
		description:
			"For Work 5f4c9376: payment policies and accounts by network, short-name rows with a CAIP-2 twin and which side of each policy pair has the stricter cap; tenant tool policies missing a policy set or mount kind or with a legacy autoApprove effect; null-subject mount fences and the policies linked to them; revision-zero user configs; gate and role-template objectives without minComplexity; enabled broad Home-write approvals; and gadget, blueprint and policy-pack board flags. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with where the Work gives one. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_column_fix_preflight: {
		title: "Legacy columns and data fixes before their clean-up",
		description:
			"For Work f77380ae and 01bc41ce: per approved column tightening, whether the column is already NOT NULL or dropped, else the rows that would violate it; failed agent session events with inline bodies; organizations without features.os; unprefixed Attempt and session keys; non-UUID user ids; and CMS custom domains without a claim. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with where the Work gives one. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_identity_preflight: {
		title: "Legacy identity scopes and bindings before their clean-up",
		description:
			"For Work 07aeeb7a: apps whose mcpConfig.toolScopes hold a bare mcp:<area> scope; active api_key principals split by their key's last use (30 days, older, never, no key row); and principals per binding and status without a scope ceiling. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with where the Work gives one. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
	legacy_memory_preflight: {
		title: "Test memory rows before their clean-up",
		description:
			"For Work 964409bb: memory facts matching the orchard proof browse filter, split archived, suffixed, by key and creation date, with their entity mentions; and duplicate muscle-memory (tedi, name) groups. Reads the core store replica when the installation has one. Each count is planned with EXPLAIN first and runs only under a fixed planner-cost bound; rows name the earlier figure to compare with where the Work gives one. Counts only.",
		scope: "platform",
		source: "core_store",
		timeLimitMs: 25_000,
		pages: false,
		postgresOnly: true,
	},
});

/** Organizations allowed to run platform reports, from a private-overlay Worker var. */
export function productionReportOperatorOrganizations(
	env: BaseContext["env"],
): Set<string> {
	const raw =
		(env as { PRODUCTION_REPORT_OPERATOR_ORGS?: string })
			.PRODUCTION_REPORT_OPERATOR_ORGS ?? "";
	return new Set(
		raw
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean),
	);
}

function cloudflareReportCredentials(env: BaseContext["env"]) {
	const token = (env as { PRODUCTION_REPORT_CF_API_TOKEN?: string })
		.PRODUCTION_REPORT_CF_API_TOKEN;
	const accountId = (env as { CF_ACCOUNT_ID?: string }).CF_ACCOUNT_ID;
	return token && accountId ? { token, accountId } : null;
}

/** Why the report cannot run for this caller, or null when it can. */
export function productionReportUnavailableReason(
	id: ProductionReportId,
	env: BaseContext["env"],
	organizationId: string,
): string | null {
	const definition = PRODUCTION_REPORTS[id];
	if (
		definition.scope === "platform" &&
		!productionReportOperatorOrganizations(env).has(organizationId)
	)
		return "Platform reports run only for the installation's operator organization (PRODUCTION_REPORT_OPERATOR_ORGS).";
	if (
		definition.postgresOnly &&
		(env as { CORE_STORE?: string }).CORE_STORE !== "postgres"
	)
		return "This report reads a Postgres core store; the installation's core store is D1.";
	if (
		definition.source === "cloudflare_api" &&
		!cloudflareReportCredentials(env)
	)
		return "The installation has no read-only Cloudflare report token (PRODUCTION_REPORT_CF_API_TOKEN) or account id.";
	if (id === "legacy_ledger_timestamps" && !env.SECRETS_MASTER_KEY)
		return "The installation has no key to protect the report cursor.";
	return null;
}

async function runRetentionBacklog(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const report = await readRetentionBacklogReport(db, {
		now: input.now,
		deadline: input.deadline,
	});
	return {
		rows: report.rows.map((row) => ({ ...row })),
		complete: report.complete,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runScorecardQueryPlan(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const plans = await explainAgentScorecardReads(db, {
		orgId: input.organizationId,
		now: input.now,
	});
	return {
		// A report cell holds at most 200 lines of 500 characters; an id list
		// in an index condition is longer.
		rows: plans.map((plan) => ({
			statement: plan.name,
			plan: plan.plan
				.slice(0, 200)
				.map((line) => (line.length > 500 ? `${line.slice(0, 499)}…` : line)),
		})),
		complete: true,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runLegacyAppMetadataShapes(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	return {
		rows: [{ ...(await readLegacyAppMetadataReport(db)) }],
		complete: true,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runUnreservedTokenCalls(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const window = { sinceInclusive: WALLET_CUTOVER_DAY };
	const rows: ProductionReportRow[] = [];
	const totals = await readUnreservedTokenCallTotals(db, window);
	rows.push({ check: "totals", ...totals });
	if (Date.now() >= input.deadline)
		return { rows, complete: false, nextCursor: null, store: coreStore(db) };
	const paths = await listUnreservedTokenCallGroups(db, window, {
		limit: 120,
	});
	rows.push(...paths.groups.map((group) => ({ check: "by_path", ...group })));
	if (Date.now() >= input.deadline)
		return { rows, complete: false, nextCursor: null, store: coreStore(db) };
	const orgs = await listUnreservedTokenCallOrganizations(db, window, {
		limit: 60,
	});
	rows.push(
		...orgs.organizations.map((org) => ({ check: "by_organization", ...org })),
	);
	return {
		rows,
		complete:
			Date.now() < input.deadline &&
			paths.totalGroups <= paths.groups.length &&
			orgs.totalOrganizations <= orgs.organizations.length,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runLegacySkillRunFallbacks(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	return {
		rows: [{ ...(await readLegacySkillRunFallbacksReport(db, input.now)) }],
		complete: true,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runLegacyDisplayStates(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const rows = await countLegacyDisplayStates(db);
	return {
		rows: rows.map((row) => ({ ...row })),
		complete: true,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runWorkLegacyShapes(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const report = await readWorkLegacyShapesReport(db, {
		deadline: input.deadline,
	});
	return {
		rows: report.rows.map((row) => ({ ...row })),
		complete: report.complete,
		nextCursor: null,
		store: coreStore(db),
	};
}

async function runRetiredPluginTables(
	input: RunInput,
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const report = await readRetiredPluginTablesReport(db, {
		deadline: input.deadline,
	});
	return {
		rows: report.rows.map((row) => ({ ...row })),
		complete: report.complete,
		nextCursor: null,
		store: coreStore(db),
	};
}

function preflightRunner(
	label: string,
	read: (
		db: BaseContext["db"],
		input: { deadline: number; now: Date },
	) => Promise<{ rows: ProductionReportRow[]; complete: boolean }>,
) {
	return async (input: RunInput): Promise<ProductionReportRun> => {
		const { rows, complete, store } = await withCachedCoreRead(
			input.context.env,
			input.context.db,
			`production_report.${label}`,
			async (db) => ({
				...(await read(db, { deadline: input.deadline, now: input.now })),
				store: coreStore(db),
			}),
		);
		return { rows, complete, nextCursor: null, store };
	};
}

const TEDI_PAGE = 50;
const TEDI_CONCURRENCY = 5;
const TEDI_TIMEOUT_MS = 5_000;
const GUEST_TARGET_PREFIX = "workspace-reminder:";

async function runLegacyGuestReminders(
	input: RunInput,
): Promise<ProductionReportRun> {
	const tedis = await listTediRuntimeTargetsPage(input.context.db, {
		afterId: input.cursor,
		limit: TEDI_PAGE,
	});
	const counts = {
		tedisInspected: 0,
		tedisUnavailable: 0,
		schedules: 0,
		guestReminders: 0,
		legacyHashedTargets: 0,
		tedisWithLegacyTargets: 0,
	};
	let lastId: string | undefined;
	let stopped = false;
	for (let at = 0; at < tedis.length; at += TEDI_CONCURRENCY) {
		const remaining = input.deadline - Date.now();
		if (remaining < TEDI_TIMEOUT_MS) {
			stopped = true;
			break;
		}
		const batch = tedis.slice(at, at + TEDI_CONCURRENCY);
		const results = await Promise.all(
			batch.map((tedi) =>
				agentAdminFetch(input.context, tedi, "/__admin/schedules", {
					method: "GET",
					timeoutMs: TEDI_TIMEOUT_MS,
				}),
			),
		);
		for (const result of results) {
			const body =
				"ok" in result && result.ok && isRecord(result.json)
					? result.json
					: null;
			const schedules =
				body?.ok === true && body.error == null && Array.isArray(body.schedules)
					? body.schedules
					: null;
			if (!schedules) {
				counts.tedisUnavailable++;
				continue;
			}
			counts.tedisInspected++;
			let legacy = 0;
			for (const raw of schedules) {
				if (!isRecord(raw)) continue;
				counts.schedules++;
				if (
					typeof raw.sessionTarget !== "string" ||
					!raw.sessionTarget.startsWith(GUEST_TARGET_PREFIX)
				)
					continue;
				counts.guestReminders++;
				if (raw.guestReminder == null) legacy++;
			}
			counts.legacyHashedTargets += legacy;
			if (legacy) counts.tedisWithLegacyTargets++;
		}
		lastId = batch.at(-1)?.id;
	}
	const more = stopped || tedis.length === TEDI_PAGE;
	return {
		rows: [counts],
		complete: !more && counts.tedisUnavailable === 0,
		nextCursor: more ? (lastId ?? input.cursor ?? null) : null,
		store: null,
	};
}

const CF_API = "https://api.cloudflare.com/client/v4";
const CF_OBJECT_PAGE = 10_000;
const CF_TIMEOUT_MS = 4_000;

const CF_NAMESPACE_PAGE_SIZE = 100;
const CF_NAMESPACE_PAGE_LIMIT = 10;

function namespacePageCount(info: unknown, page: number): number | null {
	if (!isRecord(info) || info.page !== page) return null;
	const totalPages = info.total_pages;
	if (
		typeof totalPages === "number" &&
		Number.isSafeInteger(totalPages) &&
		totalPages >= 0
	)
		return Math.max(1, totalPages);

	const perPage = info.per_page ?? CF_NAMESPACE_PAGE_SIZE;
	const totalCount = info.total_count;
	if (
		typeof perPage === "number" &&
		Number.isSafeInteger(perPage) &&
		perPage > 0 &&
		typeof totalCount === "number" &&
		Number.isSafeInteger(totalCount) &&
		totalCount >= 0
	)
		return Math.max(1, Math.ceil(totalCount / perPage));
	return null;
}

async function cloudflareGet(
	credentials: { token: string; accountId: string },
	path: string,
	query: Record<string, string>,
) {
	const url = new URL(
		`${CF_API}/accounts/${encodeURIComponent(credentials.accountId)}${path}`,
	);
	for (const [key, value] of Object.entries(query))
		url.searchParams.set(key, value);
	const response = await fetch(url, {
		headers: { Authorization: `Bearer ${credentials.token}` },
		signal: AbortSignal.timeout(CF_TIMEOUT_MS),
	});
	const json = (await response.json().catch(() => null)) as unknown;
	if (!response.ok || !isRecord(json) || json.success !== true)
		throw new Error(`Cloudflare inventory read failed (${response.status})`);
	return json;
}

async function runDurableObjectInventory(
	input: RunInput,
): Promise<ProductionReportRun> {
	const credentials = cloudflareReportCredentials(input.context.env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const cursor = input.cursor ?? "";
	const pageCursor = /^page:(\d+)\|/.exec(cursor);
	let page = Number(pageCursor?.[1] ?? 1);
	if (!Number.isSafeInteger(page) || page < 1)
		throw new Error("Invalid namespace page cursor");
	const [
		legacyNamespaceId = "",
		legacyObjectCursor,
		resumeNamespaceId = "",
		resumeCursor,
	] = cursor.slice(pageCursor?.[0].length ?? 0).split("|", pageCursor ? 4 : 2);
	let namespaceId = resumeNamespaceId;
	let resumeObjectCursor = resumeCursor;
	const rows: ProductionReportRow[] = [];
	const incomplete = (): ProductionReportRun => ({
		rows,
		complete: false,
		nextCursor: `page:${page}|${legacyNamespaceId}|${legacyObjectCursor ?? ""}|${namespaceId}|${resumeObjectCursor ?? ""}`,
		store: null,
	});

	for (let pagesRead = 0; pagesRead < CF_NAMESPACE_PAGE_LIMIT; pagesRead++) {
		if (Date.now() + CF_TIMEOUT_MS >= input.deadline) return incomplete();
		const json = await cloudflareGet(
			credentials,
			"/workers/durable_objects/namespaces",
			{ page: String(page), per_page: String(CF_NAMESPACE_PAGE_SIZE) },
		);
		const pageCount = namespacePageCount(json.result_info, page);
		if (pageCount === null || page > pageCount || !Array.isArray(json.result))
			return incomplete();

		// Older cursors mark a position in the first ten pages sorted together by id.
		const legacyFloor =
			page <= CF_NAMESPACE_PAGE_LIMIT ? legacyNamespaceId : "";
		const namespaces = json.result
			.filter(
				(entry): entry is Record<string, unknown> & { id: string } =>
					isRecord(entry) && typeof entry.id === "string",
			)
			.filter((entry) => entry.id >= legacyFloor && entry.id >= namespaceId)
			.sort((a, b) => a.id.localeCompare(b.id));
		for (const namespace of namespaces) {
			if (rows.length >= PRODUCTION_REPORT_ROW_LIMIT) {
				namespaceId = namespace.id;
				resumeObjectCursor = undefined;
				return incomplete();
			}
			const previousObjectCursor =
				(namespace.id === namespaceId ? resumeObjectCursor : undefined) ||
				(namespace.id === legacyFloor ? legacyObjectCursor : undefined);
			let objectCursor = previousObjectCursor || undefined;
			let objects = 0;
			let withStorage = 0;
			let finished = false;
			while (Date.now() + CF_TIMEOUT_MS < input.deadline) {
				const json = await cloudflareGet(
					credentials,
					`/workers/durable_objects/namespaces/${encodeURIComponent(namespace.id)}/objects`,
					{
						limit: String(CF_OBJECT_PAGE),
						...(objectCursor ? { cursor: objectCursor } : {}),
					},
				);
				const result = Array.isArray(json.result) ? json.result : [];
				objects += result.length;
				withStorage += result.filter(
					(entry) => isRecord(entry) && entry.hasStoredData === true,
				).length;
				const info = isRecord(json.result_info) ? json.result_info : null;
				objectCursor =
					typeof info?.cursor === "string" && info.cursor
						? info.cursor
						: undefined;
				if (!objectCursor || result.length === 0) {
					finished = true;
					break;
				}
			}
			rows.push({
				namespaceId: namespace.id,
				script: typeof namespace.script === "string" ? namespace.script : "",
				className: typeof namespace.class === "string" ? namespace.class : "",
				objects,
				objectsWithStorage: withStorage,
				partial: !finished || Boolean(previousObjectCursor),
			});
			if (!finished) {
				namespaceId = namespace.id;
				resumeObjectCursor = objectCursor;
				return incomplete();
			}
		}

		if (page === pageCount)
			return { rows, complete: true, nextCursor: null, store: null };

		page++;
		namespaceId = "";
		resumeObjectCursor = undefined;
		if (rows.length >= PRODUCTION_REPORT_ROW_LIMIT) break;
	}
	return incomplete();
}

async function runLedgerTimestampCensus(
	input: RunInput,
): Promise<ProductionReportRun> {
	const { db, env } = input.context;
	const cursorScope = `production-report:legacy_ledger_timestamps:${input.organizationId}`;
	const afterId = input.cursor
		? await decryptSecret(env.SECRETS_MASTER_KEY, cursorScope, input.cursor)
		: undefined;
	const result = await readLedgerTimestampCensusPage(
		db,
		afterId,
		input.deadline - Date.now(),
	);
	const nextCursor =
		result.afterId === null
			? null
			: await encryptSecret(
					env.SECRETS_MASTER_KEY,
					cursorScope,
					result.afterId,
				);
	if (nextCursor && nextCursor.length > LEDGER_REPORT_CURSOR_LIMIT)
		throw new Error("Ledger report cursor exceeds the production report limit");
	return {
		rows: [{ ...result.counts }],
		complete: nextCursor === null,
		nextCursor,
		store: coreStore(db),
	};
}

async function runTedisWithoutRuntimeProfile(
	input: RunInput,
): Promise<ProductionReportRun> {
	const { db } = input.context;
	const tedisWithoutRuntimeProfile = await countTedisWithoutRuntimeProfile(
		db,
		input.deadline - Date.now(),
	);
	return {
		rows: [{ tedisWithoutRuntimeProfile }],
		complete: true,
		nextCursor: null,
		store: coreStore(db),
	};
}

const RUNNERS: Record<
	ProductionReportId,
	(input: RunInput) => Promise<ProductionReportRun>
> = {
	retention_backlog: runRetentionBacklog,
	legacy_guest_reminder_targets: runLegacyGuestReminders,
	durable_object_inventory: runDurableObjectInventory,
	legacy_ledger_timestamps: runLedgerTimestampCensus,
	tedis_without_runtime_profile: runTedisWithoutRuntimeProfile,
	agent_scorecard_query_plan: runScorecardQueryPlan,
	legacy_app_metadata_shapes: runLegacyAppMetadataShapes,
	legacy_skill_run_fallbacks: runLegacySkillRunFallbacks,
	unreserved_token_calls: runUnreservedTokenCalls,
	legacy_display_states: runLegacyDisplayStates,
	work_item_legacy_shapes: runWorkLegacyShapes,
	retired_plugin_tables: runRetiredPluginTables,
	legacy_settings_policy_preflight: preflightRunner(
		"legacy_settings_policy_preflight",
		readSettingsPolicyPreflight,
	),
	legacy_column_fix_preflight: preflightRunner(
		"legacy_column_fix_preflight",
		readColumnFixPreflight,
	),
	legacy_identity_preflight: preflightRunner(
		"legacy_identity_preflight",
		readIdentityPreflight,
	),
	legacy_memory_preflight: preflightRunner(
		"legacy_memory_preflight",
		readMemoryPreflight,
	),
};

export async function runProductionReport(
	id: ProductionReportId,
	input: Omit<RunInput, "deadline">,
): Promise<ProductionReportRun> {
	const definition = PRODUCTION_REPORTS[id];
	const result = await RUNNERS[id]({
		...input,
		deadline: Date.now() + definition.timeLimitMs,
	});
	const truncated = result.rows.length > PRODUCTION_REPORT_ROW_LIMIT;
	return {
		...result,
		rows: result.rows.slice(0, PRODUCTION_REPORT_ROW_LIMIT),
		complete: result.complete && !truncated,
	};
}

/** The dated receipt posted on the Work Item: the report, when, and its aggregates. */
export function productionReportReceipt(input: {
	id: ProductionReportId;
	ranAt: string;
	durationMs: number;
	run: ProductionReportRun;
	cursor?: string;
}): string {
	const definition = PRODUCTION_REPORTS[input.id];
	// A ledger cursor can be longer than the comment; keep it in metadata.
	const includeCursors = input.id !== "legacy_ledger_timestamps";
	const cursor = includeCursors ? input.cursor : undefined;
	const nextCursor = includeCursors ? input.run.nextCursor : null;
	const lines = [
		`Production report receipt: \`${input.id}\` (${definition.title}), ran ${input.ranAt} in ${input.durationMs} ms.`,
		`Scope ${definition.scope}; source ${definition.source}${input.run.store ? ` (${input.run.store})` : ""}; ${input.run.rows.length} row(s); ${input.run.complete ? "complete" : "incomplete"}${cursor ? `; resumed from cursor \`${cursor}\`` : ""}${nextCursor ? `; next cursor \`${nextCursor}\`` : ""}.`,
		"",
	];
	for (const row of input.run.rows) {
		const { plan, ...cells } = row as ProductionReportRow & {
			plan?: unknown;
		};
		lines.push(
			`- ${Object.entries(cells)
				.map(
					([key, value]) => `${key}=${value === null ? "null" : String(value)}`,
				)
				.join(", ")}`,
		);
		if (Array.isArray(plan))
			for (const step of plan) lines.push(`    ${String(step)}`);
	}
	const body = lines.join("\n");
	return body.length > 3_800
		? `${body.slice(0, 3_800)}\n… (truncated; the full result was returned to the caller)`
		: body;
}
