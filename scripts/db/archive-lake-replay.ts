import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { S3Client } from "bun";
import { z } from "zod";
import {
	LOGS_EXPORT_TABLES,
	MAIN_EXPORT_TABLES,
	mapLakeObjects,
} from "./archive-lake-export";
import { decodeArchiveRows, resend, sha256 } from "./history-export";

const tableNames = [...LOGS_EXPORT_TABLES, ...MAIN_EXPORT_TABLES] as const;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const expectedLakeBindings = z
	.array(z.string().regex(/^(DB|LOGS_DB(_\d+)?)$/))
	.refine(
		(bindings) =>
			new Set(bindings).size === bindings.length &&
			bindings.includes("DB") &&
			bindings.includes("LOGS_DB"),
		"Release must name DB, LOGS_DB and every additional logs binding once",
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
			(binding === "DB" ? MAIN_EXPORT_TABLES : LOGS_EXPORT_TABLES).map(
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

interface LakeReplayReader {
	read: (key: string) => Pick<Blob, "arrayBuffer">;
	parquetRoot: string;
	duckdbSetup: string;
	diagnosticSecrets?: string[];
}

function sqlString(value: string) {
	return `'${value.replaceAll("'", "''")}'`;
}

export async function replayArchiveLake(
	request: z.input<typeof replayInput>,
	{ read, parquetRoot, duckdbSetup, diagnosticSecrets = [] }: LakeReplayReader,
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
		// Keep only the manifest locally. DuckDB reads its exact Parquet keys remotely.
		await Bun.write(manifestPath, JSON.stringify(manifest));
		const sql = await Bun.file(
			join(import.meta.dir, "archive-lake-analytics.sql"),
		).bytes();
		const duckdb = Bun.spawn(
			["duckdb", "-batch", "-bail", "-init", "/dev/null"],
			{
				cwd: scratch,
				env: { PATH: process.env.PATH, HOME: homedir() },
				// Send the temporary read-only secret over stdin, never in process arguments.
				stdin: new Blob([
					`${duckdbSetup}\n`,
					`SET temp_directory = ${sqlString(join(scratch, "spill"))};\n`,
					`SET VARIABLE lake_manifest = ${sqlString(input.manifestKey)};\n`,
					`SET VARIABLE lake_parquet_root = ${sqlString(parquetRoot)};\n`,
					sql,
				]),
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		const [exitCode, stderr] = await Promise.all([
			duckdb.exited,
			new Response(duckdb.stderr).text(),
		]);
		if (exitCode !== 0) {
			// DuckDB can quote the failing SQL statement in a diagnostic.
			const detail = diagnosticSecrets
				.reduce(
					(text, secret) =>
						text
							.replaceAll(secret.replaceAll("'", "''"), "[redacted]")
							.replaceAll(secret, "[redacted]"),
					stderr,
				)
				.trim()
				.slice(0, 4_096);
			throw new Error(
				`DuckDB archive-lake replay failed (exit ${exitCode})${detail ? `: ${detail}` : ""}`,
			);
		}
		return {
			...receipt,
			replay: "passed" as const,
			replayedAt: new Date().toISOString(),
			parquetFilesVerified: files.length,
			replaySqlSha256: sha256(sql),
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
): LakeReplayReader {
	if (!/^[a-f0-9]{32}$/.test(account) || !/^[a-z0-9-]{3,63}$/.test(bucket))
		throw new Error("Invalid replay account ID or bucket name");
	const accessKeyId = required("LAKE_REPLAY_ACCESS_KEY_ID");
	if (accessKeyId === process.env.LAKE_PARQUET_ACCESS_KEY_ID)
		throw new Error("Use a separate lake read-only credential for replay");
	const secretAccessKey = required("LAKE_REPLAY_SECRET_ACCESS_KEY");
	const endpoint = `${account}.eu.r2.cloudflarestorage.com`;
	const parquetRoot = `s3://${bucket}/`;
	const lake = new S3Client({
		bucket,
		endpoint: `https://${endpoint}`,
		region: "auto",
		accessKeyId,
		secretAccessKey,
	});
	if (!Bun.which("duckdb")) throw new Error("Install DuckDB for lake replay");
	return {
		read: (key) => lake.file(key),
		parquetRoot,
		diagnosticSecrets: [accessKeyId, secretAccessKey],
		duckdbSetup: `INSTALL httpfs; LOAD httpfs;
		CREATE TEMPORARY SECRET lake_replay (
			TYPE S3, KEY_ID ${sqlString(accessKeyId)}, SECRET ${sqlString(secretAccessKey)},
			REGION 'auto', ENDPOINT ${sqlString(endpoint)}, URL_STYLE 'path',
			SCOPE ${sqlString(parquetRoot)}
		);`,
	};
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
