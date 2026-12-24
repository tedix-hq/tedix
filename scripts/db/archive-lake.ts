#!/usr/bin/env bun
import { randomUUID } from "node:crypto";
import { S3Client, SQL } from "bun";
import { decodeParquet } from "@tedix/db/utils/parquet";
import { encodeParquet } from "@tedix/db/utils/parquet-encode";
import type { ParquetColumnSpec } from "@tedix/db/utils/parquet-schema";
import {
	type ChunkReceipt,
	exportArchiveLake,
	LAKE,
	loadSourceIndex,
	publishSourceIndex,
	type TableStats,
} from "./archive-lake-compaction";
import {
	exportD1ToLake,
	type ExportStore,
	monotonicMs,
	stderrLog,
} from "./archive-lake-export";
import {
	createLakeReplayReader,
	expectedLakeBindings,
	replayArchiveLake,
} from "./archive-lake-replay";
import type { HistoryBucket } from "./history-bucket";
import {
	createHistoryBucket,
	d1RestReader,
	parseD1Targets,
	resend,
	sha256,
} from "./history-export";

const utf8 = new TextEncoder();

/** Default wall-clock budget for the paced D1 export in one run. */
const DEFAULT_EXPORT_BUDGET_MINUTES = 60;

type WorkCompletion = {
	org_id: string;
	work_item_id: string;
	occurred_at: string;
};
const workCompletionColumns = [
	{ name: "org_id", type: "string" },
	{ name: "work_item_id", type: "string" },
	{ name: "occurred_at", type: "string" },
] satisfies (ParquetColumnSpec & { name: keyof WorkCompletion })[];

export async function publishWorkCompletions(
	rows: WorkCompletion[],
	bucket: Pick<HistoryBucket, "get" | "put">,
) {
	const bytes = encodeParquet(workCompletionColumns, rows);
	const digest = sha256(bytes);
	const key = `${LAKE}/work-completions/postgres/${digest}.parquet`;
	const decoded = decodeParquet(bytes).rows;
	if (
		decoded.length !== rows.length ||
		decoded.some((row, i) =>
			workCompletionColumns.some(({ name }) => row[name] !== rows[i]![name]),
		)
	)
		throw new Error("Postgres Work completion snapshot row mismatch");
	await bucket.put(key, bytes);
	if (sha256(await bucket.get(key)) !== digest)
		throw new Error(
			"Postgres Work completion snapshot read-back digest mismatch",
		);
	return { key, rows: rows.length, parquetSha256: digest };
}

async function exportPostgresWorkCompletions(
	url: string,
	bucket: HistoryBucket,
) {
	const client = new SQL(url, { adapter: "postgres", max: 1 });
	try {
		const rows = await client.begin("read only", async (tx) => {
			const [replica] = await tx<{ in_recovery: boolean }[]>`
				select pg_is_in_recovery() as in_recovery
			`;
			if (!replica?.in_recovery)
				throw new Error(
					"LAKE_WORK_POSTGRES_READ_URL must target a Postgres standby",
				);
			// A full statement snapshot also captures transactions that commit
			// late with a sequence below the previous night's maximum.
			return await tx<WorkCompletion[]>`
				select org_id, work_item_id, occurred_at
				from archive_lake.work_completions
			`;
		});
		return await publishWorkCompletions(rows, bucket);
	} finally {
		await client.close();
	}
}

function required(name: string) {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name} from the authorized installation`);
	return value;
}

async function main() {
	const args = Bun.argv.slice(2);
	const partial = args.length === 1 && args[0] === "--partial";
	if (args.length && !partial)
		throw new Error("Usage: bun scripts/db/archive-lake.ts [--partial]");
	const startedAt = new Date().toISOString();
	const log = stderrLog;
	const phases: { exportMs?: number; reconcileMs?: number } = {};
	const sourceCommit = partial
		? process.env.LAKE_SOURCE_COMMIT
		: required("LAKE_SOURCE_COMMIT");
	if (sourceCommit !== undefined && !/^[a-f0-9]{40}$/.test(sourceCommit))
		throw new Error("LAKE_SOURCE_COMMIT must be the full source commit SHA");
	const postgresUrl = partial
		? process.env.LAKE_WORK_POSTGRES_READ_URL
		: required("LAKE_WORK_POSTGRES_READ_URL");
	const d1 = partial
		? process.env.LAKE_EXPORT_D1_DATABASES
		: required("LAKE_EXPORT_D1_DATABASES");
	const targets = d1 ? parseD1Targets("LAKE_EXPORT_D1_DATABASES", d1) : null;
	const expectedBindings = partial
		? null
		: expectedLakeBindings.parse(
				required("LAKE_EXPECTED_D1_BINDINGS")
					.split(",")
					.map((binding) => binding.trim()),
			);
	if (
		expectedBindings &&
		(!targets ||
			Object.keys(targets).length !== expectedBindings.length ||
			expectedBindings.some((binding) => !Object.hasOwn(targets, binding)))
	)
		throw new Error(
			"LAKE_EXPORT_D1_DATABASES must match the approved LAKE_EXPECTED_D1_BINDINGS",
		);
	const account = required("CLOUDFLARE_ACCOUNT_ID");
	if (!/^[a-f0-9]{32}$/.test(account))
		throw new Error("Invalid Cloudflare account ID");
	const archive = required("LAKE_ARCHIVE_BUCKET");
	const lake = required("LAKE_PARQUET_BUCKET");
	if (archive === lake)
		throw new Error("Use separate EU archive and lake buckets");
	const endpoint = `https://${account}.eu.r2.cloudflarestorage.com`;
	const source = new S3Client({
		bucket: archive,
		endpoint,
		region: "auto",
		accessKeyId: required("LAKE_ARCHIVE_ACCESS_KEY_ID"),
		secretAccessKey: required("LAKE_ARCHIVE_SECRET_ACCESS_KEY"),
	});
	const destination = new S3Client({
		bucket: lake,
		endpoint,
		region: "auto",
		accessKeyId: required("LAKE_PARQUET_ACCESS_KEY_ID"),
		secretAccessKey: required("LAKE_PARQUET_SECRET_ACCESS_KEY"),
	});
	const replayReader = partial ? null : createLakeReplayReader(account, lake);
	const bucket = createHistoryBucket(destination);
	const lakeBucket = {
		...bucket,
		readJson: <T>(key: string) =>
			resend(async () => {
				const file = destination.file(key);
				return (await file.exists()) ? ((await file.json()) as T) : null;
			}),
	};
	let exports = null;
	if (targets) {
		const apiToken = required("LAKE_EXPORT_D1_API_TOKEN");
		const store = (binding: string): ExportStore => ({
			binding,
			read: d1RestReader({
				accountId: account,
				apiToken,
				databaseId: targets[binding]!,
				binding,
				caller: "scripts/db/archive-lake.ts",
			}),
		});
		if (!targets.DB || !targets.LOGS_DB)
			throw new Error("LAKE_EXPORT_D1_DATABASES needs DB and LOGS_DB");
		const maxPages = Number(process.env.LAKE_EXPORT_MAX_PAGES ?? 2000);
		if (!Number.isSafeInteger(maxPages) || maxPages < 1)
			throw new Error("LAKE_EXPORT_MAX_PAGES must be a positive integer");
		const budgetMinutes = Number(
			process.env.LAKE_EXPORT_TIME_BUDGET_MINUTES ??
				DEFAULT_EXPORT_BUDGET_MINUTES,
		);
		if (!Number.isSafeInteger(budgetMinutes) || budgetMinutes < 1)
			throw new Error(
				"LAKE_EXPORT_TIME_BUDGET_MINUTES must be a positive integer",
			);
		log(
			`Starting paced D1 export maxPages=${maxPages} timeBudgetMinutes=${budgetMinutes}`,
		);
		const exportStarted = monotonicMs();
		exports = await exportD1ToLake({
			main: store("DB"),
			logs: Object.keys(targets)
				.filter((binding) => binding !== "DB")
				.sort()
				.map(store),
			bucket: lakeBucket,
			maxPages,
			timeBudgetMs: budgetMinutes * 60_000,
			log,
		});
		phases.exportMs = Math.round(monotonicMs() - exportStarted);
		log(`Paced D1 export finished elapsedMs=${phases.exportMs}`);
	}
	log("Reconciling archive chunks and Parquet receipts");
	const reconcileStarted = monotonicMs();
	const previous = await loadSourceIndex(
		lakeBucket,
		log,
		replayReader && expectedBindings
			? async ({ manifestKey, manifestSha256 }) => {
					const bytes = new Uint8Array(
						await resend(() => replayReader.read(manifestKey).arrayBuffer()),
					);
					if (sha256(bytes) !== manifestSha256)
						throw new Error(
							"Legacy manifest digest does not match the pointer",
						);
					const { sourceCommit } = JSON.parse(new TextDecoder().decode(bytes));
					await replayArchiveLake(
						{ sourceCommit, manifestKey, manifestSha256, expectedBindings },
						replayReader,
					);
				}
			: undefined,
	);
	const receipts = new Map<string, ChunkReceipt[]>();
	const tableStats: TableStats[] = [];
	const tables = await exportArchiveLake(
		createHistoryBucket(source),
		lakeBucket,
		{
			previous,
			receipts,
			stats: tableStats,
			log,
		},
	);
	phases.reconcileMs = Math.round(monotonicMs() - reconcileStarted);
	log(`Parquet reconciliation finished elapsedMs=${phases.reconcileMs}`);
	const workCompletions = postgresUrl
		? await resend(() => exportPostgresWorkCompletions(postgresUrl, lakeBucket))
		: null;
	const manifest = {
		sourceCommit,
		startedAt,
		completedAt: new Date().toISOString(),
		exports,
		tables,
		workCompletions,
		timings: { phases, tables: tableStats },
	};
	const manifestKey = `${LAKE}/_runs/${manifest.completedAt.slice(0, 10)}/${randomUUID()}.json`;
	const bytes = utf8.encode(JSON.stringify(manifest));
	const manifestSha256 = sha256(bytes);
	await bucket.put(manifestKey, bytes);
	if (sha256(await bucket.get(manifestKey)) !== manifestSha256)
		throw new Error(
			`Lake run manifest read-back digest mismatch: ${manifestKey}`,
		);
	log(`Run manifest ${manifestKey} published`);
	if (replayReader && expectedBindings && sourceCommit) {
		log("Starting read-only replay");
		const replay = await replayArchiveLake(
			{ sourceCommit, manifestKey, manifestSha256, expectedBindings },
			replayReader,
		);
		await publishSourceIndex(bucket, replay, receipts);
		log(`Replay-verified source index published for ${manifestKey}`);
		console.log(JSON.stringify(replay));
		return;
	}
	console.log(
		JSON.stringify({
			mode: "partial",
			sourceCommit,
			startedAt,
			manifestKey,
			manifestSha256,
			completedAt: manifest.completedAt,
			exports,
			tables: tables.map(({ table, sourceObjects }) => ({
				table,
				sourceObjects,
			})),
			workCompletions,
		}),
	);
}

if (import.meta.main) await main();
