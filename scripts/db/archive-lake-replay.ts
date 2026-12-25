import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { S3Client } from "bun";
import { z } from "zod";
import {
	LOGS_EXPORT_TABLES,
	mapLakeObjects,
	monotonicMs,
	stderrLog,
} from "./archive-lake-export";
import { decodeArchiveRows, resend, sha256 } from "./history-export";

/**
 * Runs before the core database moved to Postgres also exported `work_events`
 * from the main D1 database, bound as `DB`. Their chunks stay in the lake, and
 * their manifests must still replay.
 */
export const RETIRED_MAIN_TABLES = ["work_events"] as const;
const tableNames = [...LOGS_EXPORT_TABLES, ...RETIRED_MAIN_TABLES] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const expectedLakeBindings = z
	.array(z.string().regex(/^(DB|LOGS_DB(_\d+)?)$/))
	.refine(
		(bindings) =>
			new Set(bindings).size === bindings.length &&
			bindings.includes("LOGS_DB"),
		"Release must name LOGS_DB and every additional binding once",
	);
const replayInput = z.object({
	sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
	manifestKey: z
		.string()
		.regex(
			/^lake\/v1\/_runs\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/,
		),
	manifestSha256: digest,
	expectedBindings: expectedLakeBindings,
});
const parquetFile = z.object({ key: z.string(), parquetSha256: digest });
const rejectFile = z.object({
	key: z.string(),
	sha256: digest,
	rows: z.int().positive(),
	sourceKey: z.string(),
});
const replayManifest = z.object({
	sourceCommit: replayInput.shape.sourceCommit,
	startedAt: z.iso.datetime(),
	completedAt: z.iso.datetime(),
	tables: z.array(
		z
			.object({
				table: z.enum(tableNames),
				sourceObjects: z.int().nonnegative(),
				rejects: z.array(rejectFile).default([]),
				rejectedRows: z.int().nonnegative().default(0),
				files: z.array(
					parquetFile.extend({
						day: z.iso.date(),
						store: z.string(),
						archiveRows: z.int().positive(),
						parquetRows: z.int().positive(),
						minRowid: z.int().nullable(),
						maxRowid: z.int().nullable(),
					}),
				),
			})
			.refine(
				({ sourceObjects, files, rejects, rejectedRows }) =>
					(sourceObjects === 0) === (files.length + rejects.length === 0) &&
					rejects.length <= sourceObjects &&
					rejects.reduce((sum, file) => sum + file.rows, 0) === rejectedRows,
				"Parquet or reject counts do not match the table's source objects",
			),
	),
	exports: z.array(
		z.object({
			binding: z.string(),
			table: z.enum(tableNames),
			stoppedBy: z.literal("done"),
		}),
	),
	workCompletions: parquetFile.extend({ rows: z.int().nonnegative() }),
});

export function verifyReplayManifest(
	input: z.input<typeof replayInput>,
	bytes: Uint8Array,
) {
	const receipt = replayInput.parse(input);
	if (sha256(bytes) !== receipt.manifestSha256)
		throw new Error(
			"Run manifest SHA-256 does not match the scheduler receipt",
		);
	const manifest = replayManifest.parse(
		JSON.parse(new TextDecoder().decode(bytes)),
	);
	if (
		manifest.sourceCommit !== receipt.sourceCommit ||
		Date.parse(manifest.startedAt) > Date.parse(manifest.completedAt) ||
		receipt.manifestKey.split("/")[3] !== manifest.completedAt.slice(0, 10)
	)
		throw new Error(
			"Run manifest does not match the release commit or UTC run date",
		);

	const awaiting = new Set(
		receipt.expectedBindings.flatMap((binding) =>
			(binding === "DB" ? RETIRED_MAIN_TABLES : LOGS_EXPORT_TABLES).map(
				(table) => `${binding}/${table}`,
			),
		),
	);
	for (const result of manifest.exports) {
		if (!awaiting.delete(`${result.binding}/${result.table}`))
			throw new Error("Unexpected or duplicate paced export result");
	}
	if (awaiting.size)
		throw new Error(
			`Missing paced export results: ${[...awaiting].join(", ")}`,
		);

	const missingTables = new Set(tableNames);
	const keys = new Set<string>();
	for (const entry of manifest.tables) {
		if (!missingTables.delete(entry.table))
			throw new Error("Repeated Parquet table");
		for (const file of entry.files) {
			const keyPattern = new RegExp(
				`^lake/v1/${entry.table}/day=${file.day}/[a-f0-9]{64}\\.parquet$`,
			);
			if (!keyPattern.test(file.key) || keys.has(file.key))
				throw new Error("Invalid or repeated Parquet partition key");
			keys.add(file.key);
		}
		const rejectSources = new Set<string>();
		for (const reject of entry.rejects) {
			const ref = sha256(new TextEncoder().encode(reject.sourceKey));
			if (
				entry.table !== "audit_events" ||
				reject.key !==
					`lake/v1/_rejects/audit_events/${ref}-${reject.sha256}.ndjson.gz` ||
				rejectSources.has(reject.sourceKey)
			)
				throw new Error("Invalid or repeated archive reject file");
			rejectSources.add(reject.sourceKey);
		}
	}
	if (missingTables.size) throw new Error("Missing Parquet tables");
	const snapshot = manifest.workCompletions;
	if (
		snapshot.key !==
		`lake/v1/work-completions/postgres/${snapshot.parquetSha256}.parquet`
	)
		throw new Error("Invalid Postgres Work snapshot key");

	return {
		manifest,
		files: [...manifest.tables.flatMap((entry) => entry.files), snapshot],
		receipt: {
			...receipt,
			startedAt: manifest.startedAt,
			completedAt: manifest.completedAt,
			exports: manifest.exports,
			rejectedRows: manifest.tables.reduce(
				(sum, table) => sum + table.rejectedRows,
				0,
			),
		},
	};
}

type LakeRead = (key: string) => Pick<Blob, "arrayBuffer">;

/** Files held on disk at once. The whole lake does not fit on a hosted runner. */
const REPLAY_BATCH_FILES = 500;
/** Parallel downloads. Each file is one request, so latency sets the pace. */
const REPLAY_DOWNLOADS = 48;
/** The closing report reads these tables again, so their files stay on disk. */
const REPORT_TABLES = new Set<string>(["tedi_call_costs", "work_events"]);

function sqlString(value: string) {
	return `'${value.replaceAll("'", "''")}'`;
}

async function runDuckdb(cwd: string, sql: string[]) {
	const duckdb = Bun.spawn(
		["duckdb", "-batch", "-bail", "-init", "/dev/null", "replay.duckdb"],
		{
			cwd,
			env: { PATH: process.env.PATH },
			stdin: new Blob(sql),
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const [exitCode, stderr] = await Promise.all([
		duckdb.exited,
		new Response(duckdb.stderr).text(),
	]);
	if (exitCode !== 0)
		throw new Error(
			`DuckDB archive-lake replay failed (exit ${exitCode}): ${stderr.trim().slice(0, 4_096)}`,
		);
}

export async function replayArchiveLake(
	request: z.input<typeof replayInput>,
	read: LakeRead,
	{ batchFiles = REPLAY_BATCH_FILES, log = stderrLog } = {},
) {
	const input = replayInput.parse(request);
	const manifestBytes = new Uint8Array(
		await resend(() => read(input.manifestKey).arrayBuffer()),
	);
	const { manifest, files, receipt } = verifyReplayManifest(
		input,
		manifestBytes,
	);
	await mapLakeObjects(
		manifest.tables.flatMap((entry) => entry.rejects),
		async (reject) => {
			const bytes = new Uint8Array(
				await resend(() => read(reject.key).arrayBuffer()),
			);
			if (
				sha256(bytes) !== reject.sha256 ||
				decodeArchiveRows(bytes).length !== reject.rows
			)
				throw new Error(
					`Reject file digest or row count mismatch: ${reject.key}`,
				);
		},
	);
	const scratch = await mkdtemp(join(tmpdir(), "archive-lake-replay-"));
	try {
		const manifestPath = join(scratch, input.manifestKey);
		await mkdir(dirname(manifestPath), { recursive: true });
		// DuckDB uses the same parsed paths the replay checked and downloaded.
		await Bun.write(manifestPath, JSON.stringify(manifest));
		const [filesSql, reportSql] = await Promise.all(
			["archive-lake-files.sql", "archive-lake-analytics.sql"].map((name) =>
				Bun.file(join(import.meta.dir, name)).text(),
			),
		);
		const reportKeys = new Set(
			manifest.tables.flatMap((entry) =>
				REPORT_TABLES.has(entry.table)
					? entry.files.map((file) => file.key)
					: [],
			),
		);
		// The snapshot is the last file and has no partition of its own, so it
		// joins the last batch of partition files.
		const partitions = files.length - 1;
		const started = monotonicMs();
		for (let from = 0; from < partitions || from === 0; from += batchFiles) {
			const last = from + batchFiles >= partitions;
			const batch = files.slice(from, last ? undefined : from + batchFiles);
			const batchStarted = monotonicMs();
			await mapLakeObjects(
				batch,
				async ({ key }) => {
					const bytes = await resend(() => read(key).arrayBuffer());
					await Bun.write(join(scratch, key), bytes);
				},
				REPLAY_DOWNLOADS,
			);
			const downloaded = monotonicMs();
			await runDuckdb(scratch, [
				`SET temp_directory = ${sqlString(join(scratch, "spill"))};\n`,
				`SET VARIABLE lake_manifest = ${sqlString(input.manifestKey)};\n`,
				`SET VARIABLE lake_batch = [${batch.map(({ key }) => sqlString(key)).join(", ")}];\n`,
				filesSql!,
				...(last ? [reportSql!] : []),
			]);
			await mapLakeObjects(batch, async ({ key }) => {
				if (!reportKeys.has(key)) await rm(join(scratch, key));
			});
			log(
				`replay files=${from + batch.length}/${files.length} downloadMs=${Math.round(downloaded - batchStarted)} checkMs=${Math.round(monotonicMs() - downloaded)} elapsedMs=${Math.round(monotonicMs() - started)}`,
			);
		}
		return {
			...receipt,
			replay: "passed" as const,
			replayedAt: new Date().toISOString(),
			parquetFilesVerified: files.length,
			replaySqlSha256: sha256(Buffer.from(filesSql! + reportSql!)),
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

function required(name: string) {
	const value = process.env[name];
	if (!value)
		throw new Error(`Set ${name} from the approved replay configuration`);
	return value;
}

export function createLakeReplayReader(
	account: string,
	bucket: string,
): LakeRead {
	if (!/^[a-f0-9]{32}$/.test(account) || !/^[a-z0-9-]{3,63}$/.test(bucket))
		throw new Error("Invalid replay account ID or bucket name");
	const accessKeyId = required("LAKE_REPLAY_ACCESS_KEY_ID");
	if (accessKeyId === process.env.LAKE_PARQUET_ACCESS_KEY_ID)
		throw new Error("Use a separate lake read-only credential for replay");
	const lake = new S3Client({
		bucket,
		endpoint: `https://${account}.eu.r2.cloudflarestorage.com`,
		region: "auto",
		accessKeyId,
		secretAccessKey: required("LAKE_REPLAY_SECRET_ACCESS_KEY"),
	});
	if (!Bun.which("duckdb")) throw new Error("Install DuckDB for lake replay");
	return (key) => lake.file(key);
}

async function main() {
	const [sourceCommit, manifestKey, manifestSha256, ...expectedBindings] =
		Bun.argv.slice(2);
	const input = replayInput.parse({
		sourceCommit,
		manifestKey,
		manifestSha256,
		expectedBindings,
	});
	const account = required("CLOUDFLARE_ACCOUNT_ID");
	const reader = createLakeReplayReader(
		account,
		required("LAKE_PARQUET_BUCKET"),
	);
	console.log(JSON.stringify(await replayArchiveLake(input, reader)));
}

if (import.meta.main) await main();
