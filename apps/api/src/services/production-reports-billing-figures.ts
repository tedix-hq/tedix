import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { readBillingFigureStores } from "@tedix/db/queries/billing-figure-stores-report";
import {
	countBillingConversations,
	countRuntimeRecords,
	countWithheldRecords,
} from "@tedix/db/queries/billing-figure-withholding";
import { getPlatformCronCheckpoint } from "@tedix/db/queries/platform-cron-executions/checkpoints";
import type { LogArchiveSource } from "@tedix/db/utils/log-archive";
import {
	parseWithholdingState,
	WITHHOLDING_CHECKPOINT,
} from "./billing-figure-withholding";
import {
	countStoredBillingReads,
	OWN_STORES_CURSOR,
} from "./production-reports-cloudflare";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import {
	createR2ParquetLogArchiveSource,
	PG_ARCHIVE_PREFIX,
} from "./r2-log-archive";

const ARCHIVED_TABLES = ["kernel_runtime_events", "tedi_runtime_events"];
const ARCHIVE_CURSOR = "archive:";
const ARCHIVE_CONCURRENCY = 4;
/** Time one archived object may take before the page has to end. */
const ARCHIVE_RESERVE_MS = 4_000;

interface ArchivedObject {
	key: string;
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
					key: `${ARCHIVE_CURSOR}${objects.length}`,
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
		if (row.runId) runs.add(row.runId);
	}
	return { matched, runs: runs.size };
}

async function readArchives(
	input: ProductionReportRunInput,
): Promise<Pick<ProductionReportRun, "rows" | "complete" | "nextCursor">> {
	const bucket = input.context.env.TEDI_R2_BUCKET;
	if (!bucket)
		return {
			rows: [{ store: "archive", error: "binding_unavailable" }],
			complete: false,
			nextCursor: `${OWN_STORES_CURSOR}0`,
		};
	const source = createR2ParquetLogArchiveSource(bucket);
	const objects = await listArchivedObjects(bucket, source);
	const start = Number(input.cursor?.slice(ARCHIVE_CURSOR.length) || 0);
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
					runs: 0,
					unreadableObjects: 0,
				};
				totals.set(name, total);
				try {
					const { matched, runs } = await countArchivedObject(source, object);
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
		nextCursor:
			at < objects.length ? `${ARCHIVE_CURSOR}${at}` : `${OWN_STORES_CURSOR}0`,
	};
}

/**
 * Core store and logs databases first, then the archived event tables, then
 * the stores each organization and workspace has of its own.
 */
export async function runBillingFigureStores(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	if (input.cursor?.startsWith(OWN_STORES_CURSOR)) {
		const page = await countStoredBillingReads(input);
		return {
			...page,
			complete: page.complete && page.nextCursor === null,
			store: null,
		};
	}
	if (input.cursor?.startsWith(ARCHIVE_CURSOR)) {
		const page = await readArchives(input);
		return { ...page, complete: false, store: "r2" };
	}
	const page = await readBillingFigureStores(input.context.db, input);
	return {
		rows: [
			...page.rows,
			{
				store: "core and logs",
				blocksRead: page.read,
				failedBlocks: page.rows.reduce(
					(total, row) => total + (row.counts ?? 0),
					0,
				),
			},
		] as ProductionReportRow[],
		complete: false,
		nextCursor: page.nextCursor ?? `${ARCHIVE_CURSOR}0`,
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
				...(step && "conversation" in step
					? await countBillingConversations(context.db, step.conversation)
					: {}),
			},
			...(await countWithheldRecords(context.db)),
			...(await countRuntimeRecords(context.db)),
			...Object.entries(left).map(([source, count]) => ({
				source,
				left: count,
			})),
			...originals.values(),
		],
		complete: state?.phase === "finished",
		nextCursor: null,
		store: "postgres",
	};
}
