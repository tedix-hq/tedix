import { createHash } from "node:crypto";
import {
	type BillingReadPage,
	type BillingReadPosition,
	countInStores,
} from "@tedix/api-contract/utils/billing-read-counts";
import { ROOM_BILLING_READ_COUNTS_PATH } from "@tedix/api-contract/utils/workspace-room";
import {
	durableObjectIdFromName,
	durableObjectIdFromString,
	durableObjectNamespace,
	durableObjectStubByName,
} from "@tedix/worker-kit/durable-objects";
import {
	PRODUCTION_REPORT_ROW_LIMIT,
	type ProductionReportRow,
} from "@tedix/api-contract/schemas/production-reports";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	countMissingResponses,
	countOpenSessions,
} from "@tedix/db/queries/organization-store-census";
import { listOrganizationIds } from "@tedix/db/queries/billing-figure-stores-report";
import { readTediObjectNames } from "@tedix/db/queries/tedi-object-names";
import type { BaseContext } from "../rpc/context";
import { agentAdminFetch } from "../rpc/routers/tedis/runtime-admin";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

export function cloudflareReportCredentials(env: BaseContext["env"]) {
	const token = (env as { PRODUCTION_REPORT_CF_API_TOKEN?: string })
		.PRODUCTION_REPORT_CF_API_TOKEN;
	const accountId = (env as { CF_ACCOUNT_ID?: string }).CF_ACCOUNT_ID;
	return token && accountId ? { token, accountId } : null;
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

/** The one namespace of a class in the installation's account. */
async function findNamespaceId(
	credentials: { token: string; accountId: string },
	className: string,
): Promise<string> {
	const matches: string[] = [];
	for (let page = 1; page <= CF_NAMESPACE_PAGE_LIMIT; page++) {
		const json = await cloudflareGet(
			credentials,
			"/workers/durable_objects/namespaces",
			{ page: String(page), per_page: String(CF_NAMESPACE_PAGE_SIZE) },
		);
		const pageCount = namespacePageCount(json.result_info, page);
		if (pageCount === null || !Array.isArray(json.result))
			throw new Error("Cloudflare namespace listing is incomplete");
		for (const entry of json.result)
			if (
				isRecord(entry) &&
				entry.class === className &&
				typeof entry.id === "string"
			)
				matches.push(entry.id);
		if (page >= pageCount) break;
	}
	if (matches.length !== 1)
		throw new Error(
			`Expected one ${className} namespace, found ${matches.length}`,
		);
	return matches[0]!;
}

export async function runDurableObjectInventory(
	input: ProductionReportRunInput,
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

const TEDI_CLASS = "AgentTediDO";

/** Every id with stored data in a namespace; throws rather than return a part. */
async function listStoredObjectIds(
	credentials: { token: string; accountId: string },
	namespaceId: string,
): Promise<string[]> {
	const ids: string[] = [];
	let cursor = "";
	for (let page = 0; page < 3; page++) {
		const json = await cloudflareGet(
			credentials,
			`/workers/durable_objects/namespaces/${encodeURIComponent(namespaceId)}/objects`,
			{ limit: String(CF_OBJECT_PAGE), ...(cursor ? { cursor } : {}) },
		);
		if (!Array.isArray(json.result))
			throw new Error("Cloudflare object listing is incomplete");
		for (const entry of json.result)
			if (
				isRecord(entry) &&
				entry.hasStoredData === true &&
				typeof entry.id === "string"
			)
				ids.push(entry.id);
		const info = isRecord(json.result_info) ? json.result_info : null;
		cursor = typeof info?.cursor === "string" ? info.cursor : "";
		// Cloudflare returns a cursor on the last page too; the next one is empty.
		if (!cursor || json.result.length === 0) return ids;
	}
	throw new Error("Cloudflare object listing did not finish");
}

export async function runStoreInspection(
	input: ProductionReportRunInput,
	approved:
		| { intents: number; subscriptions: number }
		| { maxIntents: number; subscriptions: number }
		| { maxIntents: number; maxSubscriptions: number },
	fixedListApproval?: string,
): Promise<ProductionReportRun> {
	const env = input.context.env;
	const credentials = cloudflareReportCredentials(env);
	const wallets = env.WALLET;
	const broker = env.INTENT_STORE_INSPECTION as unknown as
		| { inspect(id: string): Promise<unknown> }
		| undefined;
	if (!credentials || !wallets || !broker)
		throw new Error("Store inspection unavailable");
	const inventory = async (name: string) =>
		(
			await listStoredObjectIds(
				credentials,
				await findNamespaceId(credentials, name),
			)
		).sort();
	let [intents, subscriptions] = await Promise.all([
		inventory("SessionIntentOwner"),
		inventory("McpSubscriptionDurableObject"),
	]);
	const kv = env.IDENTITY_ROUTING_KV;
	const key = "store-inspection:" + fixedListApproval;
	const fingerprint = (kind: string, id: string) =>
		createHash("sha256")
			.update(key + ":" + kind + ":" + id)
			.digest("hex");
	const originalCounts = [intents.length, subscriptions.length] as const;
	if (fixedListApproval) {
		if (!kv || !("maxSubscriptions" in approved))
			throw new Error("Snapshot unavailable");
		if (input.cursor) {
			const hashes = await kv.get<string[]>(key, "json");
			if (!Array.isArray(hashes)) throw new Error("Snapshot unavailable");
			const saved = new Set(hashes);
			intents = intents.filter((id) => saved.has(fingerprint("intent", id)));
			subscriptions = subscriptions.filter((id) =>
				saved.has(fingerprint("subscription", id)),
			);
			if (intents.length + subscriptions.length !== hashes.length)
				throw new Error("Original store missing");
		}
	}
	if (
		("maxIntents" in approved
			? intents.length > approved.maxIntents
			: intents.length !== approved.intents) ||
		("maxSubscriptions" in approved
			? subscriptions.length > approved.maxSubscriptions
			: subscriptions.length !== approved.subscriptions) ||
		new Set(intents).size !== intents.length ||
		new Set(subscriptions).size !== subscriptions.length
	)
		throw new Error("Approved inventory changed");
	const version = createHash("sha256")
		.update(JSON.stringify([intents, subscriptions]))
		.digest("hex");
	const targets = [...subscriptions, ...intents];
	// Bind a bounded grant to the exact sorted inventory before opening any owner.
	if ("maxIntents" in approved && !input.cursor) {
		if (fixedListApproval && kv) {
			if ((await kv.get(key)) !== null)
				throw new Error("Snapshot already exists");
			await kv.put(
				key,
				JSON.stringify([
					...intents.map((id) => fingerprint("intent", id)),
					...subscriptions.map((id) => fingerprint("subscription", id)),
				]),
				{ expirationTtl: 3600 },
			);
		}
		return {
			rows: [
				{
					intents: intents.length,
					subscriptions: subscriptions.length,
					inspected: 0,
				},
			],
			complete: targets.length === 0,
			nextCursor: targets.length ? version + ":0" : null,
			store: null,
		};
	}
	const start = input.cursor ? Number(input.cursor.split(":")[1]) : 0;
	if (
		input.cursor &&
		(!Number.isSafeInteger(start) ||
			start < ("maxIntents" in approved ? 0 : 1) ||
			start >= targets.length ||
			input.cursor !== version + ":" + start)
	)
		throw new Error("Store inventory or cursor changed");
	let at = start;
	const counts = { current: 0, absent: 0, upgraded: 0 };
	const end = Math.min(start + 400, targets.length);
	while (at < end && Date.now() + 4000 < input.deadline) {
		const batch = targets.slice(at, Math.min(end, at + 10));
		const results = await Promise.allSettled(
			batch.map(async (id, i) => {
				if (at + i >= subscriptions.length) return broker.inspect(id);
				const stub = durableObjectNamespace(wallets, env).get(
					durableObjectIdFromString(wallets, env, id),
				);
				const result = await stub.fetch(
					"https://store-inspection.internal/check-wallet-baseline",
					{ method: "POST" },
				);
				if (!result.ok) throw new Error("Subscription check unavailable");
				return result.json();
			}),
		);
		for (const result of results) {
			if (
				result.status !== "fulfilled" ||
				(result.value !== "upgraded" &&
					result.value !== "absent" &&
					result.value !== "current")
			)
				throw new Error(
					"Store inspection stopped on an incomplete or failed check",
				);
			counts[result.value]++;
		}
		at += batch.length;
	}
	if (at === start && at < targets.length)
		throw new Error("No time left for a store check");
	return {
		rows: [
			{
				...counts,
				inspected: at - start,
				through: at,
				total: targets.length,
				laterIntents: originalCounts[0] - intents.length,
				laterSubscriptions: originalCounts[1] - subscriptions.length,
			},
		],
		complete: at === targets.length,
		nextCursor: at < targets.length ? version + ":" + at : null,
		store: null,
	};
}

const CENSUS_COUNTS = [
	"storedObjects",
	"liveStores",
	"retiredStores",
	"formerNameStores",
	"unmatchedStores",
	"liveTedisWithoutStore",
	"retiredTedisWithoutStore",
	"liveWithoutSessionTable",
	"liveCurrent",
	"livePredatingChain",
	"liveUnavailable",
	"liveSessionEntries",
] as const;
/** Null until the deployed runtime reports them. */
const CENSUS_LATER_COUNTS = [
	"liveShapesInspected",
	"guestRemindersWithoutOwner",
	"subAgentRowsNotPathV2",
	"outboxEntriesWithoutClass",
	"pendingDailyEntries",
	"legacyPendingPush",
	"runtimeAdmissionPredatesChain",

	"liveTedisNeverUsedWithoutStore",
	"liveOwnerMatches",
	"liveOwnerMissing",
	"liveOwnerOtherTedi",
	"liveOwnerOtherOrganization",
] as const;

/**
 * Reconciles the tedi runtime namespace against tedi records. The inventory is
 * listed before the records are read, so a tedi created in between shows as
 * without a store, never as an unmatched object.
 */
export async function runTediSessionStoreCensus(
	input: ProductionReportRunInput,
	inspection?: {
		retired: number;
		unmatched: number;
		migration?: { older: number; entries: number };
	},
): Promise<ProductionReportRun> {
	const credentials = cloudflareReportCredentials(input.context.env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const storedIds = await listStoredObjectIds(
		credentials,
		await findNamespaceId(credentials, TEDI_CLASS),
	);
	const names = await readTediObjectNames(input.context.db);
	if (!names.edgeSlug) throw new Error("No live tedi to route the census by");
	const response = await agentAdminFetch(
		input.context,
		{ slug: names.edgeSlug },
		"/__internal/session-store/census",
		{
			method: "POST",
			body: {
				storedIds,
				live: names.live,
				neverUsed: names.neverUsed,
				retired: names.retired,
				former: names.former,
				owners: names.owners,
				inspection,
			},
			timeoutMs: Math.max(1, input.deadline - Date.now()),
		},
	);
	const counts =
		"ok" in response &&
		response.ok &&
		isRecord(response.json) &&
		isRecord(response.json.counts)
			? response.json.counts
			: null;
	if (inspection) {
		const keys = [
			...(inspection.migration ? ["upgraded", "entriesBefore"] : []),
			"retiredStores",
			"unmatchedStores",
			"withoutSessionTable",
			"current",
			"predatingChain",
			"unavailable",
			"sessionEntries",
		] as const;
		if (!counts || keys.some((k) => typeof counts[k] !== "number"))
			throw new Error("Non-live inspection unavailable or inventory changed");
		return {
			rows: [Object.fromEntries(keys.map((k) => [k, counts[k] as number]))],
			complete:
				counts.unavailable === 0 &&
				(!inspection.migration ||
					(counts.upgraded === inspection.migration.older &&
						counts.predatingChain === 0 &&
						counts.sessionEntries === inspection.migration.entries &&
						counts.entriesBefore === counts.sessionEntries)),
			nextCursor: null,
			store: null,
		};
	}
	if (!counts || CENSUS_COUNTS.some((key) => typeof counts[key] !== "number"))
		throw new Error("Tedi runtime census unavailable");
	const row = Object.fromEntries(
		CENSUS_COUNTS.map((key) => [key, counts[key] as number]),
	) as Record<(typeof CENSUS_COUNTS)[number], number>;
	return {
		rows: [
			{
				...row,
				...Object.fromEntries(
					CENSUS_LATER_COUNTS.map((key) => [
						key,
						typeof counts[key] === "number" ? counts[key] : null,
					]),
				),
				liveTedisSharingStoreName: names.liveSharingName,
				liveTedisOnUsedStoreName: names.liveOnUsedName,
				liveTedis: names.live.length,
				liveTedisNotActive: names.liveNotActive,
				tedisWithoutRuntimeProfile: names.missingRuntimeProfiles,
				retiredTedis: names.retired.length,
			},
		],
		complete:
			row.liveUnavailable === 0 &&
			counts.liveShapesInspected === row.liveStores,
		nextCursor: null,
		store: null,
	};
}

const WORKSPACE_CLASS = "WorkspaceDO";
const WORKSPACE_OBJECT_PAGE = 50;
const WORKSPACE_SWEEP_TIMEOUT_MS = 5_000;

interface WorkspaceSchemaSweep {
	sweepOwnSchemaVersions(objectIds: string[]): Promise<{
		expectedVersion: number;
		stores: Array<
			| {
					objectId: string;
					version: number;
					unrecordedAlarm: number | null;
					withheldTitles: { replaced: number; restored: number; kept: number };
			  }
			| { objectId: string; error: "unavailable" }
		>;
	}>;
}

/**
 * Pages through the WORKSPACE namespace's stored objects and reads each
 * store's schema version through the workspace Worker. Opening a store
 * applies its pending schema steps.
 */
export async function runWorkspaceStoreLegacyShapes(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const credentials = cloudflareReportCredentials(input.context.env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const runtime = (
		input.context.env as unknown as { WORKSPACE_RUNTIME?: WorkspaceSchemaSweep }
	).WORKSPACE_RUNTIME;
	if (!runtime) throw new Error("Workspace runtime binding unavailable");
	let [namespaceId = "", objectCursor = ""] = (input.cursor ?? "").split(
		"|",
		2,
	);
	if (!namespaceId) {
		namespaceId = await findNamespaceId(credentials, WORKSPACE_CLASS);
	}
	const counts = {
		storesRead: 0,
		storesUnavailable: 0,
		storesBelowExpectedVersion: 0,
		expectedVersion: 0,
		alarmsWithoutDeadline: 0,
		latestAlarmWithoutDeadline: null as string | null,
		chatTitlesReplaced: 0,
		chatTitlesPutBack: 0,
		chatTitlesKeptWithShare: 0,
	};
	for (;;) {
		if (Date.now() + CF_TIMEOUT_MS * 2 >= input.deadline)
			return {
				rows: [counts],
				complete: false,
				nextCursor: `${namespaceId}|${objectCursor}`,
				store: null,
			};
		const json = await cloudflareGet(
			credentials,
			`/workers/durable_objects/namespaces/${encodeURIComponent(namespaceId)}/objects`,
			{
				limit: String(WORKSPACE_OBJECT_PAGE),
				...(objectCursor ? { cursor: objectCursor } : {}),
			},
		);
		const result = Array.isArray(json.result) ? json.result : [];
		const ids = result
			.filter(
				(entry): entry is { id: string; hasStoredData: true } =>
					isRecord(entry) &&
					entry.hasStoredData === true &&
					typeof entry.id === "string",
			)
			.map((entry) => entry.id);
		if (ids.length) {
			const sweep = await Promise.race([
				runtime.sweepOwnSchemaVersions(ids),
				new Promise<null>((resolve) =>
					setTimeout(() => resolve(null), WORKSPACE_SWEEP_TIMEOUT_MS),
				),
			]);
			// Nothing from this page is counted; the caller retries the same cursor.
			if (!sweep) throw new Error("Workspace store sweep timed out");
			counts.expectedVersion = sweep.expectedVersion;
			for (const store of sweep.stores) {
				if ("error" in store) {
					counts.storesUnavailable++;
					continue;
				}
				counts.storesRead++;
				if (store.version < sweep.expectedVersion)
					counts.storesBelowExpectedVersion++;
				if (store.unrecordedAlarm === undefined)
					throw new Error("The workspace Worker does not report alarms yet");
				if (!store.withheldTitles)
					throw new Error("The workspace Worker does not report titles yet");
				counts.chatTitlesReplaced += store.withheldTitles.replaced;
				counts.chatTitlesPutBack += store.withheldTitles.restored;
				counts.chatTitlesKeptWithShare += store.withheldTitles.kept;
				if (store.unrecordedAlarm === null) continue;
				counts.alarmsWithoutDeadline++;
				const due = new Date(store.unrecordedAlarm).toISOString();
				if (due > (counts.latestAlarmWithoutDeadline ?? ""))
					counts.latestAlarmWithoutDeadline = due;
			}
		}
		const info = isRecord(json.result_info) ? json.result_info : null;
		const next =
			typeof info?.cursor === "string" && info.cursor ? info.cursor : "";
		if (!next || result.length === 0)
			return {
				rows: [counts],
				complete: counts.storesUnavailable === 0,
				nextCursor: null,
				store: null,
			};
		objectCursor = next;
	}
}

const ORGANIZATION_STORE_CLASS = "OrganizationInteractionStore";

interface OrganizationStoreCensus {
	organizationStoreCensus(objectIds: string[]): Promise<
		Array<
			| {
					tables: { name: string; rows: number }[];
					closedSessionIds: string[];
					waitingResponseIds: string[];
			  }
			| { error: "unavailable" }
		>
	>;
	organizationLogCensus(
		objectIds: string[],
	): Promise<Array<{ tables: string[] } | { error: "unavailable" }>>;
}

const ORGANIZATION_LOG_CLASS = "OrganizationLogStore";
/** Held appends of the finished move to the log store. */
const PENDING_APPENDS_TABLE = "pending_change_records";

/** Row counts per table over every organization store that holds data. */
export async function runOrganizationStoreCensus(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const credentials = cloudflareReportCredentials(input.context.env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const runtime = (
		input.context.env as unknown as {
			WORKSPACE_RUNTIME?: OrganizationStoreCensus;
		}
	).WORKSPACE_RUNTIME;
	if (!runtime) throw new Error("Workspace runtime binding unavailable");
	const ids = await listStoredObjectIds(
		credentials,
		await findNamespaceId(credentials, ORGANIZATION_STORE_CLASS),
	);
	const logIds = await listStoredObjectIds(
		credentials,
		await findNamespaceId(credentials, ORGANIZATION_LOG_CLASS),
	);
	const [stores, logs] = await Promise.all([
		runtime.organizationStoreCensus(ids),
		runtime.organizationLogCensus(logIds),
	]);
	const logTables = logs.flatMap((log) =>
		"tables" in log ? [log.tables] : [],
	);
	const logsUnavailable = logs.length - logTables.length;
	const tables = new Map<string, { stores: number; rows: number }>();
	const closedSessionIds: string[] = [];
	const waitingResponseIds: string[] = [];
	let unavailable = 0;
	for (const store of stores) {
		if ("error" in store) {
			unavailable++;
			continue;
		}
		closedSessionIds.push(...store.closedSessionIds);
		waitingResponseIds.push(...store.waitingResponseIds);
		for (const { name, rows } of store.tables) {
			const total = tables.get(name) ?? { stores: 0, rows: 0 };
			tables.set(name, { stores: total.stores + 1, rows: total.rows + rows });
		}
	}
	const { db } = input.context;
	return {
		rows: [
			{
				storesRead: stores.length - unavailable,
				storesUnavailable: unavailable,
				closedSessionsOpenInPostgres: await countOpenSessions(
					db,
					closedSessionIds,
				),
				waitingRepliesMissingInPostgres: await countMissingResponses(
					db,
					waitingResponseIds,
				),
			},
			{
				logStoresRead: logTables.length,
				logStoresUnavailable: logsUnavailable,
				logStoresWithPendingAppendsTable: logTables.filter((names) =>
					names.includes(PENDING_APPENDS_TABLE),
				).length,
			},
			...[...tables]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([table, total]) => ({ table, ...total })),
		],
		complete: unavailable === 0 && logsUnavailable === 0,
		nextCursor: null,
		store: null,
	};
}

type CountStores = (
	context: BaseContext,
	ids: string[],
	from: BillingReadPosition | undefined,
) => Promise<BillingReadPage>;

/** A page of counts from the agents' runtime, which owns these stores. */
export async function runtimeBillingReads(
	context: BaseContext,
	edgeSlug: string,
	body: Record<string, unknown>,
): Promise<BillingReadPage> {
	const response = await agentAdminFetch(
		context,
		{ slug: edgeSlug },
		"/__internal/billing-read-counts",
		{ method: "POST", body, timeoutMs: COUNT_STORES_TIMEOUT_MS },
	);
	if (!("ok" in response) || !response.ok || !isRecord(response.json))
		throw new Error("Agent runtime could not count its stores");
	return response.json as unknown as BillingReadPage;
}

const workspaceStore =
	(store: "ORGANIZATION_INTERACTIONS" | "ORGANIZATION_LOG" | "WORKSPACE") =>
	({ env }: BaseContext, ids: string[], from?: BillingReadPosition) => {
		const runtime = (
			env as unknown as { WORKSPACE_RUNTIME?: StoredBillingReads }
		).WORKSPACE_RUNTIME;
		if (!runtime) throw new Error("Workspace runtime binding unavailable");
		return runtime.storedBillingReadCounts(store, ids, from);
	};

const runtimeStore =
	(store: "computers" | "apps" | "agents"): CountStores =>
	async (context, objects, from) => {
		const names = await readTediObjectNames(context.db);
		if (!names.edgeSlug) throw new Error("No live tedi to route the count by");
		return runtimeBillingReads(context, names.edgeSlug, {
			store,
			objects,
			from,
			...(store === "agents" && {
				names: [...new Set([...names.live, ...names.retired, ...names.former])],
			}),
		});
	};

/** Home has to be opened by its organization, or it forgets whose it is. */
const homeStore: CountStores = async ({ db, env }, ids, from) => {
	const organizations = new Map(
		(await listOrganizationIds(db)).map((id) => [
			durableObjectIdFromName(env.KERNEL, env, id).toString(),
			id,
		]),
	);
	return countInStores(ids, from, (id, at) => {
		const organizationId = organizations.get(id);
		if (!organizationId) throw new Error("Home of a removed organization");
		return durableObjectStubByName(
			env.KERNEL,
			env,
			organizationId,
		).billingReadCounts(at);
	});
};

const roomStore: CountStores = ({ env }, ids, from) => {
	const rooms = env.APP_DRAFT_ROOM as DurableObjectNamespace;
	return countInStores(ids, from, async (id, at) => {
		const response = await durableObjectNamespace(rooms, env)
			.get(durableObjectIdFromString(rooms, env, id))
			.fetch(`https://collab.internal${ROOM_BILLING_READ_COUNTS_PATH}`, {
				method: "POST",
				body: JSON.stringify({ from: at }),
			});
		if (!response.ok) throw new Error("Document room could not be counted");
		return response.json();
	});
};

/** Every kind of store that keeps text of people, agents or apps. */
const BILLING_READ_STORES: readonly {
	className: string;
	read: CountStores;
}[] = [
	{
		className: ORGANIZATION_STORE_CLASS,
		read: workspaceStore("ORGANIZATION_INTERACTIONS"),
	},
	{
		className: ORGANIZATION_LOG_CLASS,
		read: workspaceStore("ORGANIZATION_LOG"),
	},
	{ className: WORKSPACE_CLASS, read: workspaceStore("WORKSPACE") },
	{ className: TEDI_CLASS, read: runtimeStore("agents") },
	{ className: "TediComputerWorkspaceDO", read: runtimeStore("computers") },
	{ className: "WorkspaceAppHostDO", read: runtimeStore("apps") },
	{ className: "CollabRoom", read: roomStore },
	{ className: "KernelDOv4", read: homeStore },
];
export const OWN_STORES_CURSOR = "stores:";
const COUNTED_STORES = 25;
const COUNT_STORES_TIMEOUT_MS = 6_000;

interface StoredBillingReads {
	storedBillingReadCounts(
		store: "ORGANIZATION_INTERACTIONS" | "ORGANIZATION_LOG" | "WORKSPACE",
		objectIds: string[],
		from?: BillingReadPosition,
	): Promise<BillingReadPage>;
}

/**
 * Rows that name a billing read, in the stores outside the core database.
 * The cursor holds the kind of store, its namespace, the listing page and,
 * for a store left unfinished, its object with the table and row to go on from.
 */
export async function countStoredBillingReads(
	input: ProductionReportRunInput,
): Promise<Pick<ProductionReportRun, "rows" | "complete" | "nextCursor">> {
	const credentials = cloudflareReportCredentials(input.context.env);
	if (!credentials) throw new Error("Cloudflare report token unavailable");
	const [
		index = "0",
		namespaceId,
		objectCursor = "",
		object,
		table,
		after,
		part,
	] = (input.cursor ?? "")
		.slice(OWN_STORES_CURSOR.length)
		.split("|")
		.map(decodeURIComponent);
	const at = BILLING_READ_STORES[Number(index)];
	if (!at) throw new Error("Unknown billing figure report cursor");
	const namespace =
		namespaceId || (await findNamespaceId(credentials, at.className));
	const read = { store: at.className, storesRead: 0, storesUnavailable: 0 };
	const tables = new Map<string, ProductionReportRow>();
	const page = (nextCursor: string | null) => ({
		rows: [...tables.values(), read],
		complete: read.storesUnavailable === 0,
		nextCursor,
	});
	const cursorAt = (...parts: string[]) =>
		OWN_STORES_CURSOR +
		[index, namespace, ...parts].map(encodeURIComponent).join("|");
	let cursor = objectCursor;
	let open = object;
	while (
		Date.now() + CF_TIMEOUT_MS + COUNT_STORES_TIMEOUT_MS <
		input.deadline
	) {
		const json = await cloudflareGet(
			credentials,
			`/workers/durable_objects/namespaces/${encodeURIComponent(namespace)}/objects`,
			{ limit: String(COUNTED_STORES), ...(cursor ? { cursor } : {}) },
		);
		if (!Array.isArray(json.result))
			throw new Error("Cloudflare object listing is incomplete");
		const ids = json.result.flatMap((entry) =>
			isRecord(entry) &&
			entry.hasStoredData === true &&
			typeof entry.id === "string"
				? [entry.id]
				: [],
		);
		if (open) {
			const first = ids.indexOf(open);
			if (first < 0) throw new Error("The unfinished store is not listed");
			ids.splice(0, first);
		}
		const counted = ids.length
			? await Promise.race([
					at.read(
						input.context,
						ids,
						open && table !== undefined && after !== undefined
							? { table, after, ...(part && { part }) }
							: undefined,
					),
					new Promise<null>((resolve) =>
						setTimeout(() => resolve(null), COUNT_STORES_TIMEOUT_MS),
					),
				])
			: { stores: [] };
		// Nothing of this page is counted; the caller retries the same cursor.
		if (!counted) throw new Error("Counting stored billing reads timed out");
		open = undefined;
		const { stores, next } = counted;
		for (const [position, store] of stores.entries()) {
			if ("error" in store) {
				read.storesUnavailable++;
				continue;
			}
			if (position !== next?.store) read.storesRead++;
			for (const {
				table,
				rows,
				withFigure = 0,
				quoting,
				failed,
			} of store.counts) {
				const total = tables.get(table) ?? {
					store: at.className,
					table,
					rows: 0,
					withFigure: 0,
					quoting: 0,
					failed: 0,
				};
				total.rows = Number(total.rows) + rows;
				total.withFigure = Number(total.withFigure) + withFigure;
				total.quoting = Number(total.quoting) + quoting;
				total.failed = Number(total.failed) + (failed ? 1 : 0);
				tables.set(table, total);
			}
		}
		if (next)
			return page(
				cursorAt(
					cursor,
					ids[next.store]!,
					...(next.from
						? [next.from.table, next.from.after, next.from.part ?? ""]
						: []),
				),
			);
		const info = isRecord(json.result_info) ? json.result_info : null;
		cursor = typeof info?.cursor === "string" ? info.cursor : "";
		if (!cursor || json.result.length === 0) {
			const following = Number(index) + 1;
			return page(
				following < BILLING_READ_STORES.length
					? `${OWN_STORES_CURSOR}${following}`
					: null,
			);
		}
	}
	return page(cursorAt(cursor));
}
