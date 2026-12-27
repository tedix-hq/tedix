import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import {
	listLogStoreNames,
	type QuotingChat,
	type QuotingEvents,
	readBillingFigureLogs,
	readBillingFigureStores,
} from "@tedix/db/queries/billing-figure-stores-report";
import {
	countBillingConversations,
	countRuntimeRecords,
	countWithheldRecords,
	withholdQuotingEvents,
} from "@tedix/db/queries/billing-figure-withholding";
import { getPlatformCronCheckpoint } from "@tedix/db/queries/platform-cron-executions/checkpoints";
import type { LogArchiveSource } from "@tedix/db/utils/log-archive";
import {
	parseWithholdingState,
	WITHHOLDING_CHECKPOINT,
} from "./billing-figure-withholding";
import {
	CENSUS_CHECKPOINT,
	censusComplete,
	censusRows,
	FILES_TRACK,
	MODEL_LOG_TRACK,
	parseCensusState,
	SAVED_RESULTS_TRACK,
} from "./billing-answer-census-state";
import { countFiles, countGraph, FILE_RANGES } from "./billing-answer-files";
import { countModelCalls } from "./billing-answer-model-log";
import { countSites } from "./billing-answer-sites";
import {
	BILLING_READ_STORES,
	countRepositories,
	countSavedToolResults,
	countStoredBillingReads,
	REPOSITORIES_TRACK,
	runtimeBillingReads,
} from "./production-reports-cloudflare";
import {
	ANSWERS_CHECKPOINT,
	parseAnswersState,
} from "./quoted-billing-answers";
import { readTediObjectNames } from "@tedix/db/queries/tedi-object-names";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import {
	createR2ParquetLogArchiveSource,
	PG_ARCHIVE_PREFIX,
} from "./r2-log-archive";

const ARCHIVED_TABLES = ["kernel_runtime_events", "tedi_runtime_events"];
const ARCHIVE_CONCURRENCY = 4;
/** Time one archived object may take before the page has to end. */
const ARCHIVE_RESERVE_MS = 4_000;

interface ArchivedObject {
	table: string;
	ownerId: string;
	partitionId: string;
	month: string;
	rowCount: number;
}

async function listArchivedObjects(
	bucket: R2Bucket,
	source: LogArchiveSource,
): Promise<ArchivedObject[]> {
	const objects: ArchivedObject[] = [];
	for (const table of ARCHIVED_TABLES) {
		const prefix = `${PG_ARCHIVE_PREFIX}${table}/`;
		let cursor: string | undefined;
		const owners: string[] = [];
		do {
			const page = await bucket.list({ prefix, delimiter: "/", cursor });
			owners.push(
				...page.delimitedPrefixes.map((path) =>
					decodeURIComponent(path.slice(prefix.length, -1)),
				),
			);
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		for (const ownerId of owners.sort())
			for (const partition of await source.listPartitions({ table, ownerId }))
				objects.push({
					table,
					ownerId,
					partitionId: partition.id,
					month: partition.month,
					rowCount: partition.rowCount,
				});
	}
	return objects;
}

async function countArchivedObject(
	source: LogArchiveSource,
	object: ArchivedObject,
) {
	let matched = 0;
	let quoting = 0;
	const runs = new Set<string>();
	const page = await source.readPage<{ runId?: string | null }>({
		table: object.table,
		ownerId: object.ownerId,
		partitionIds: [object.partitionId],
		limit: object.rowCount,
		order: "asc",
	});
	for (const row of page.rows) {
		const body = JSON.stringify(row);
		if (!BILLING_FIGURE_TOOLS.some((tool) => body.includes(tool))) continue;
		matched++;
		if (withoutQuotedAnswers(row as JsonValue) !== row) quoting++;
		if (row.runId) runs.add(row.runId);
	}
	return { matched, quoting, runs: runs.size };
}

async function readArchives(
	input: ProductionReportRunInput,
): Promise<Pick<ProductionReportRun, "rows" | "complete" | "nextCursor">> {
	const bucket = input.context.env.TEDI_R2_BUCKET;
	if (!bucket)
		return {
			rows: [{ store: "archive", error: "binding_unavailable" }],
			complete: false,
			nextCursor: null,
		};
	const source = createR2ParquetLogArchiveSource(bucket);
	const objects = await listArchivedObjects(bucket, source);
	const start = Number(input.cursor ?? 0);
	const totals = new Map<string, ProductionReportRow>();
	let complete = true;
	let read = 0;
	let at = start;
	while (
		at < objects.length &&
		input.deadline - Date.now() > ARCHIVE_RESERVE_MS
	) {
		const batch = objects.slice(at, at + ARCHIVE_CONCURRENCY);
		await Promise.all(
			batch.map(async (object) => {
				const name = `${object.table}:${object.month}`;
				const total = totals.get(name) ?? {
					store: "archive",
					table: object.table,
					month: object.month,
					rows: 0,
					quoting: 0,
					runs: 0,
					unreadableObjects: 0,
				};
				totals.set(name, total);
				try {
					const { matched, quoting, runs } = await countArchivedObject(
						source,
						object,
					);
					total.quoting = Number(total.quoting) + quoting;
					total.rows = Number(total.rows) + matched;
					total.runs = Number(total.runs) + runs;
					read++;
				} catch {
					complete = false;
					total.unreadableObjects = Number(total.unreadableObjects) + 1;
					console.warn("[production-report] archived event count failed", {
						table: object.table,
						month: object.month,
					});
				}
			}),
		);
		at += batch.length;
	}
	return {
		rows: [
			...totals.values(),
			...(start === 0
				? ARCHIVED_TABLES.filter(
						(table) => !objects.some((object) => object.table === table),
					).map((table) => ({ store: "archive", table, rows: 0 }))
				: []),
			{ store: "archive", tablesRead: read, archivedObjects: objects.length },
		],
		complete,
		nextCursor: at < objects.length ? String(at) : null,
	};
}

/** Chats one call of the agents' runtime looks up. */
const CHATS_PER_CALL = 50;

/** Saved chats with a quoted answer in the events already counted. */
async function readChats(
	input: ProductionReportRunInput,
	chats: readonly QuotingChat[],
): Promise<BillingReadsPage> {
	const names = await readTediObjectNames(input.context.db);
	const agents = new Map(
		Object.entries(names.owners).map(([name, { tediId }]) => [tediId, name]),
	);
	// A retired agent's chats open for nobody.
	const objects = chats.flatMap(({ tediId, conversationId }) => {
		const agentName = agents.get(tediId);
		return agentName ? [{ agentName, conversationId }] : [];
	});
	const [at = "0", table, after] = (input.cursor ?? "0")
		.split("|")
		.map(decodeURIComponent);
	const start = Number(at);
	const batch = objects.slice(start, start + CHATS_PER_CALL);
	if (!batch.length || !names.edgeSlug)
		return {
			rows: [{ store: "agent chats", storesRead: 0 }],
			complete: true,
			nextCursor: null,
		};
	const { stores, next } = await runtimeBillingReads(
		input.context,
		names.edgeSlug,
		{
			store: "chats",
			objects: batch,
			withhold: true,
			...(table && after !== undefined && { from: { table, after } }),
		},
	);
	const total = {
		store: "agent chats",
		table: "saved chat",
		rows: 0,
		withFigure: 0,
		quoting: 0,
		failed: 0,
	};
	let [storesRead, storesUnavailable] = [0, 0];
	for (const [index, store] of stores.entries()) {
		if ("error" in store) {
			storesUnavailable++;
			continue;
		}
		if (index !== next?.store) storesRead++;
		for (const count of store.counts) {
			total.rows += count.rows;
			total.withFigure += count.withFigure;
			total.quoting += count.quoting;
			if (count.failed) total.failed++;
		}
	}
	return {
		rows: [total, { store: "agent chats", storesRead, storesUnavailable }],
		complete: storesUnavailable === 0,
		nextCursor: [
			start + (next?.store ?? batch.length),
			...(next?.from ? [next.from.table, next.from.after] : []),
		]
			.map(encodeURIComponent)
			.join("|"),
	};
}

export interface BillingReadsPage {
	rows: ProductionReportRow[];
	/** Conversations to look up later in the agents' own stores. */
	chats?: QuotingChat[];
	complete: boolean;
	nextCursor: string | null;
	/** The store took too long; the next page asks for less, later. */
	busy?: true;
}

const LOGS_TRACK = "logs ";
const STORES_TRACK = "stores ";

/**
 * Every kind of store there is, each read on its own: the core store, each log
 * database, the archived events, the stores of agents, apps and workspaces,
 * saved files, long tool results, published sites, the knowledge graph and the
 * log of model calls.
 * The chats those events point to come last.
 */
export const countTracks = (context: ProductionReportRunInput["context"]) => ({
	first: [
		...BILLING_READ_STORES.map(({ className }) => STORES_TRACK + className),
		"sites",
		"graph",
		"core",
		...listLogStoreNames(context.db).map((name) => LOGS_TRACK + name),
		"archive",
		MODEL_LOG_TRACK,
		REPOSITORIES_TRACK,
		SAVED_RESULTS_TRACK,
		...FILE_RANGES.map((range) => FILES_TRACK + range),
	],
	last: ["chats"],
});

/** One page of one kind of store. */
export async function countBillingReadsPage(
	input: ProductionReportRunInput,
	track: string,
	/** Conversations whose events quote an answer. */
	chats: readonly QuotingChat[],
	/** Only files saved since are read; an earlier count read the others. */
	filesSince?: string,
): Promise<BillingReadsPage> {
	const { db } = input.context;
	if (track.startsWith(STORES_TRACK))
		return countStoredBillingReads(input, track.slice(STORES_TRACK.length));
	if (track.startsWith(FILES_TRACK))
		return countFiles(
			input,
			track.slice(FILES_TRACK.length),
			undefined,
			filesSince,
		);
	if (track === "sites") return countSites(input);
	if (track === "graph") return countGraph(input);
	if (track === "archive") return readArchives(input);
	if (track === MODEL_LOG_TRACK) return countModelCalls(input);
	if (track === REPOSITORIES_TRACK) return countRepositories(input);
	if (track === SAVED_RESULTS_TRACK) return countSavedToolResults(input);
	if (track === "chats") return readChats(input, chats);
	const store = track.startsWith(LOGS_TRACK)
		? track.slice(LOGS_TRACK.length)
		: "core";
	const cleaned: ProductionReportRow[] = [];
	const clean = async ({ table, ids }: QuotingEvents) => {
		cleaned.push({
			store,
			table,
			cleaned: await withholdQuotingEvents(db, store, table, ids, new Date()),
		});
	};
	const readCore = async () => {
		const { events, ...page } = await readBillingFigureStores(db, input);
		for (const found of events) await clean(found);
		return page;
	};
	const page =
		store === "core"
			? await readCore()
			: await readBillingFigureLogs(db, store, input, clean);
	return {
		...page,
		rows: [
			...page.rows,
			...cleaned,
			{
				store,
				blocksRead: page.read,
				failedBlocks: page.rows.reduce(
					(total, row) => total + (row.counts ?? 0),
					0,
				),
			},
		] as ProductionReportRow[],
		complete: true,
	};
}

/** Totals of the count that runs in the background; see its service. */
export async function runBillingFigureStores({
	context,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const saved = await getPlatformCronCheckpoint(context.db, CENSUS_CHECKPOINT);
	const state = saved ? parseCensusState(saved) : null;
	const { first, last } = countTracks(context);
	return {
		rows: state
			? censusRows(state)
			: [{ store: "count", phase: "not started" }],
		complete: state !== null && censusComplete(state, [...first, ...last]),
		nextCursor: null,
		store: "postgres",
	};
}

/** What the clean-up moved, and what its closing check still found. */
export async function runBillingFiguresWithheld({
	context,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const saved = await getPlatformCronCheckpoint(
		context.db,
		WITHHOLDING_CHECKPOINT,
	);
	const state = saved ? parseWithholdingState(saved) : null;
	const { left, kept } =
		state && "left" in state ? state : { left: {}, kept: {} };
	const step = state?.phase === "check" ? state.at : state;
	const savedAnswers = await getPlatformCronCheckpoint(
		context.db,
		ANSWERS_CHECKPOINT,
	);
	const answers = savedAnswers ? parseAnswersState(savedAnswers) : null;
	const originals = new Map<string, ProductionReportRow>();
	for (const [name, count] of Object.entries(kept)) {
		const at = name.lastIndexOf(":");
		const source = name.slice(0, at);
		originals.set(source, {
			...(originals.get(source) ?? { source }),
			[name.slice(at + 1)]: count,
		});
	}
	return {
		rows: [
			{
				source: "job",
				phase: state?.phase ?? null,
				...(state?.phase === "check" ? { checking: state.at.phase } : {}),
				...(state?.found ? { chatsWithSomethingLeft: state.found.length } : {}),
				...(step && "conversation" in step
					? await countBillingConversations(context.db, step.conversation)
					: {}),
				// How far a long chat is, in the store that is furthest behind.
				...(step?.phase === "events" && step.stores
					? {
							eventsUntil:
								Object.values(step.stores)
									.map((at) => at?.createdAt ?? "")
									.sort()[0] ?? null,
						}
					: {}),
			},
			{ source: "quoted answers", phase: answers?.phase ?? null },
			...Object.entries({ ...answers?.changed, ...answers?.left }).map(
				([table]) => ({
					source: `quoted answers: ${table}`,
					changed: answers?.changed[table] ?? 0,
					left: answers?.left[table] ?? 0,
				}),
			),
			...(await countWithheldRecords(context.db)),
			...(await countRuntimeRecords(context.db)),
			...Object.entries(left).map(([source, count]) => ({
				source,
				left: count,
			})),
			...originals.values(),
		],
		complete:
			state?.phase === "finished" &&
			answers?.phase === "finished" &&
			!state.found?.length &&
			!Object.values(left).some((count) => count > 0) &&
			!Object.values(answers.left).some((count) => count > 0) &&
			![...originals.values()].some(
				({ missing, unchanged, broken }) =>
					Number(missing) > 0 || Number(unchanged) > 0 || Number(broken) > 0,
			),
		nextCursor: null,
		store: "postgres",
	};
}
