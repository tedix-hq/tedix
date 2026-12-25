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
	type TediOrganizations,
} from "./archive-lake-export";
import {
	createLakeReplayReader,
	expectedLakeBindings,
	replayArchiveLake,
} from "./archive-lake-replay";
import type { HistoryRead } from "@tedix/db/queries/history-export";
import type { HistoryBucket } from "./history-bucket";
import {
	createHistoryBucket,
	d1RestReader,
	parseD1Targets,
	postgresReader,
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

/** Refuse a primary, so the export never adds load to the live database. */
async function requireStandby(read: HistoryRead) {
	const [replica] = await read("select pg_is_in_recovery() as in_recovery", []);
	if (replica?.in_recovery !== true)
		throw new Error(
			"LAKE_WORK_POSTGRES_READ_URL must target a Postgres standby",
		);
}

/**
 * Each tedi's organization from the `archive_lake.tedi_organizations` view.
 * Checks up front that the view can be read and holds rows: without it, usage
 * rows would lose their organization, so the export must stop instead.
 */
export async function openTediOrganizations(
	read: HistoryRead,
): Promise<TediOrganizations> {
	const refuse = (reason: string, cause?: unknown) =>
		new Error(
			`Cannot read tedi organizations from archive_lake.tedi_organizations: ${reason}. Give the LAKE_WORK_POSTGRES_READ_URL login SELECT on that view, then run again. Export cursors have not moved past any affected row.`,
			{ cause },
		);
	const query = async (text: string, params: string[]) => {
		try {
			return await read(text, params);
		} catch (error) {
			throw refuse(
				error instanceof Error ? error.message : String(error),
				error,
			);
		}
	};
	const [any] = await query(
		"select id, organization_id from archive_lake.tedi_organizations limit 1",
		[],
	);
	if (!any) throw refuse("the view returned no rows");
	return async (ids) => {
		const owners = new Map<string, string>();
		const rows = await query(
			"select id, organization_id from archive_lake.tedi_organizations where id in (select json_array_elements_text($1::text::json))",
			[JSON.stringify(ids)],
		);
		for (const { id, organization_id: organization } of rows) {
			if (typeof id !== "string" || typeof organization !== "string")
				throw refuse("a tedi has no organization");
			owners.set(id, organization);
		}
		return owners;
	};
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
	const d1 = partial
		? process.env.LAKE_EXPORT_D1_DATABASES
		: required("LAKE_EXPORT_D1_DATABASES");
	// The export takes each tedi's organization from Postgres, so it needs the
	// standby connection too.
	const postgresUrl =
		partial && !d1
			? process.env.LAKE_WORK_POSTGRES_READ_URL
			: required("LAKE_WORK_POSTGRES_READ_URL");
	const targets = d1 ? parseD1Targets("LAKE_EXPORT_D1_DATABASES", d1) : null;
	if (targets && ("DB" in targets || !targets.LOGS_DB))
		throw new Error(
			"LAKE_EXPORT_D1_DATABASES takes LOGS_DB and its shards only; the main D1 database is retired",
		);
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
		const postgres = new SQL(postgresUrl!, { adapter: "postgres", max: 1 });
		log(
			`Starting paced D1 export maxPages=${maxPages} timeBudgetMinutes=${budgetMinutes}`,
		);
		const exportStarted = monotonicMs();
		try {
			const read = postgresReader(postgres);
			await requireStandby(read);
			exports = await exportD1ToLake({
				logs: Object.keys(targets).sort().map(store),
				tediOrganizations: await openTediOrganizations(read),
				bucket: lakeBucket,
				maxPages,
				timeBudgetMs: budgetMinutes * 60_000,
				log,
			});
		} finally {
			await postgres.close();
		}
		phases.exportMs = Math.round(monotonicMs() - exportStarted);
		log(`Paced D1 export finished elapsedMs=${phases.exportMs}`);
	}
	log("Reconciling archive chunks and Parquet receipts");
	const reconcileStarted = monotonicMs();
	const previous = await loadSourceIndex(lakeBucket, log);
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
