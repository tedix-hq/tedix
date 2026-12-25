#!/usr/bin/env bun
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { S3Client, SQL } from "bun";
import {
	createHistoryReader,
	createPostgresHistoryReader,
	HISTORY_TABLES,
	type HistoryRead,
	type HistoryRow,
	type HistoryTable,
	postgresHistoryKey,
} from "@tedix/db/queries/history-export";
import { remoteD1QueryRest } from "../lib/remote-d1";
import { type HistoryBucket, objectKeys } from "./history-bucket";
import { verifyLedger } from "./history-ledger";
import { collectLedger } from "./history-ledger-collection";
import { inRange } from "./history-range";

/** Names the core Postgres database in a pack. */
const MAIN_SOURCE = "postgres";

type Sleep = (ms: number) => Promise<unknown>;

/**
 * Resend an idempotent request that failed. A long run makes thousands of
 * requests, and one closed socket ended the 5 Dec 2026 nightly lake run
 * before it wrote a manifest. A request that can never succeed fails the
 * same way, 21 seconds later.
 */
export async function resend<T>(
	request: () => Promise<T>,
	sleep: Sleep = Bun.sleep,
): Promise<T> {
	for (const waitMs of [1_000, 5_000, 15_000]) {
		try {
			return await request();
		} catch {
			await sleep(waitMs);
		}
	}
	return request();
}

export function createHistoryBucket(
	client: S3Client,
	sleep?: Sleep,
): HistoryBucket {
	return {
		list: (options) => resend(() => client.list(options), sleep),
		get: (key) =>
			resend(async () => {
				// S3File.arrayBuffer() transparently decompresses content-encoded archives.
				const response = await fetch(client.presign(key, { expiresIn: 60 }), {
					decompress: false,
					redirect: "error",
				});
				if (!response.ok)
					throw new Error(`R2 read failed (${response.status})`);
				return new Uint8Array(await response.arrayBuffer());
			}, sleep),
		put: async (key, bytes) => {
			// Rewriting the same key with the same bytes is safe to repeat.
			await resend(
				() =>
					client.file(key).write(bytes, { type: "application/octet-stream" }),
				sleep,
			);
		},
	};
}

interface HistoryFile {
	path: string;
	sha256: string;
	bytes: number;
	table: string | null;
	source: string;
	rows: number | null;
	from: string | null;
	to: string | null;
	inputSha256?: string;
}

export const sha256 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

export function rowTime(table: HistoryTable, row: HistoryRow): string | null {
	if (!table.time) return null;
	const raw = row[table.time];
	const value =
		table.epoch && typeof raw === "number"
			? // Postgres epoch seconds carry microseconds; floor to milliseconds.
				Math.floor(Math.round(raw * 1_000_000) / 1000)
			: typeof raw === "string"
				? Date.parse(
						/(Z|[+-]\d\d:\d\d)$/.test(raw) ? raw : `${raw.replace(" ", "T")}Z`,
					)
				: NaN;
	if (!Number.isFinite(value))
		throw new Error(`Invalid timestamp in ${table.table}`);
	return new Date(value).toISOString();
}

export function decodeArchiveRows(input: Uint8Array): HistoryRow[] {
	return gunzipSync(input)
		.toString("utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as HistoryRow);
}

/** Never prune by the object's day: it names only the chunk's first row. */
export async function* archiveKeys(
	bucket: Pick<HistoryBucket, "list">,
	prefix: string,
) {
	let continuationToken: string | undefined;
	const seen = new Set<string>();
	do {
		const page = await bucket.list({ prefix, continuationToken });
		for (const object of page.contents ?? []) {
			if (!object.key.startsWith(prefix) || !object.key.endsWith(".ndjson.gz"))
				throw new Error("Unexpected archive key");
			yield object.key;
		}
		if (!page.isTruncated) break;
		const next = page.nextContinuationToken;
		if (!next || seen.has(next))
			throw new Error("Archive pagination did not advance");
		seen.add(next);
		continuationToken = next;
	} while (true);
}

export async function exportHistory(params: {
	organization: string;
	from: string;
	to: string;
	output: string;
	/** The core Postgres database. */
	main: HistoryRead;
	/** Every D1 logs partition. */
	logs: { binding: string; read: HistoryRead }[];
	bucket: HistoryBucket;
	verifier: Uint8Array;
	ledgerKeys?: Record<string, string>;
	ledgerKeyProvenance?: string;
}) {
	const { organization, bucket, logs } = params;
	if (!organization || organization === "_platform")
		throw new Error("An organization is required");
	const from = new Date(params.from).toISOString();
	const to = new Date(params.to).toISOString();
	if (from >= to) throw new Error("from must precede to (exclusive)");
	if (
		!logs.some((store) => store.binding === "LOGS_DB") ||
		new Set(logs.map((store) => store.binding)).size !== logs.length ||
		logs.some((store) => !/^LOGS_DB(?:_\d+)?$/.test(store.binding))
	)
		throw new Error("Supply LOGS_DB and every numbered logs binding once");
	const startedAt = new Date().toISOString();
	const prefix = `history-exports/v1/${encodeURIComponent(organization)}/${randomUUID()}/`;
	// Refuse to mix a new pack with an earlier or incomplete export.
	await mkdir(params.output, { recursive: false, mode: 0o700 });
	const files: HistoryFile[] = [];
	const scans: {
		table: string;
		source: string;
		rows: number;
		highWater?: number;
		objects?: number;
	}[] = [];
	const write = async (
		path: string,
		bytes: Uint8Array,
		detail: Omit<HistoryFile, "path" | "bytes" | "sha256">,
	) => {
		await writeFile(join(params.output, path), bytes, {
			mode: 0o600,
			flag: "wx",
		});
		await bucket.put(prefix + path, bytes);
		if (sha256(await bucket.get(prefix + path)) !== sha256(bytes))
			throw new Error(`R2 read-back mismatch: ${path}`);
		files.push({ path, bytes: bytes.length, sha256: sha256(bytes), ...detail });
	};
	const writeRows = async (
		table: HistoryTable,
		source: string,
		rows: HistoryRow[],
		inputSha256?: string,
	) => {
		if (!rows.length) return;
		const times = rows
			.map((row) => rowTime(table, row))
			.filter((time): time is string => time !== null)
			.sort();
		await write(
			`${String(files.length).padStart(6, "0")}-${table.table}.ndjson`,
			new TextEncoder().encode(
				rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
			),
			{
				table: table.table,
				source,
				rows: rows.length,
				from: times[0] ?? null,
				to: times.at(-1) ?? null,
				...(inputSha256 ? { inputSha256 } : {}),
			},
		);
	};
	const main = createPostgresHistoryReader(params.main);
	const owners = {
		skill_runs: await main.owners("skill_runs", organization),
		tedis: await main.owners("tedis", organization),
	};
	// Source order follows retention: main -> logs -> archive, so a forward move
	// during collection can add copies but cannot remove an unread source row.
	for (const table of HISTORY_TABLES) {
		const scan = { table: table.table, source: MAIN_SOURCE, rows: 0 };
		let after = "";
		while (true) {
			const rows = await main.page(table, { organization, from, to, after });
			await writeRows(table, MAIN_SOURCE, rows);
			scan.rows += rows.length;
			if (rows.length < 500) break;
			const next = rows.at(-1)?.[postgresHistoryKey(table)];
			if (typeof next !== "string" || next === after)
				throw new Error("Postgres pagination did not advance");
			after = next;
		}
		scans.push(scan);
	}
	for (const store of logs) {
		const reader = createHistoryReader(store.read);
		for (const table of HISTORY_TABLES) {
			if (!table.logs) continue;
			const highWater = await reader.highWater(table);
			const scan = {
				table: table.table,
				source: store.binding,
				highWater,
				rows: 0,
			};
			const ownerIds = table.indirect ? owners[table.indirect] : null;
			// Bound the ownership parameter as well as each result page.
			for (let start = 0; start < (ownerIds?.length ?? 1); start += 500) {
				let after = 0;
				while (true) {
					const rows = await reader.page(table, {
						organization,
						from,
						to,
						after,
						highWater,
						owners: ownerIds?.slice(start, start + 500),
					});
					await writeRows(table, store.binding, rows);
					scan.rows += rows.length;
					if (rows.length < 500) break;
					const next = rows.at(-1)?.__rowid;
					if (typeof next !== "number" || next <= after)
						throw new Error("D1 pagination did not advance");
					after = next;
				}
			}
			scans.push(scan);
		}
	}
	for (const table of HISTORY_TABLES) {
		if (!table.logs || !table.time) continue;
		const scan = {
			table: table.table,
			source: "d1-archive/v1",
			rows: 0,
			objects: 0,
		};
		const archivePrefix = `d1-archive/v1/${table.table}/${encodeURIComponent(organization)}/`;
		for await (const key of archiveKeys(bucket, archivePrefix)) {
			const input = await bucket.get(key);
			const rows = decodeArchiveRows(input);
			const selected = rows.filter((row) => {
				if (!table.indirect && row[table.owner] !== organization)
					throw new Error(`Archive tenant mismatch: ${key}`);
				const time = rowTime(table, row)!;
				return time >= from && time < to;
			});
			await writeRows(table, key, selected, sha256(input));
			scan.rows += selected.length;
			scan.objects++;
		}
		scans.push(scan);
	}
	const auditTable: HistoryTable = {
		table: "audit_daily_export",
		owner: "organizationId",
		time: "timestamp",
		logs: false,
	};
	const auditScan = {
		table: auditTable.table,
		source: "audit-exports/v1",
		rows: 0,
		objects: 0,
	};
	for await (const key of objectKeys(
		bucket,
		`audit-exports/v1/${organization}/`,
	)) {
		if (!key.endsWith(".jsonl.gz"))
			throw new Error("Unexpected audit export key");
		const input = await bucket.get(key);
		const rows = gunzipSync(input)
			.toString("utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as HistoryRow);
		const selected = rows.filter((row) => {
			if (row.organizationId !== organization)
				throw new Error("Audit export tenant mismatch");
			return inRange(row.timestamp, from, to);
		});
		await writeRows(auditTable, key, selected, sha256(input));
		auditScan.rows += selected.length;
		auditScan.objects++;
	}
	scans.push(auditScan);
	const ledgerObjects = await collectLedger(bucket, organization, from, to);
	const ledger = await verifyLedger(
		ledgerObjects,
		organization,
		from,
		to,
		params.ledgerKeys ?? {},
	);
	for (const object of ledgerObjects) {
		await write(
			`${String(files.length).padStart(6, "0")}-ledger.json`,
			object.bytes,
			{
				table: null,
				source: object.key,
				rows: null,
				from: null,
				to: null,
			},
		);
	}
	const build = await Bun.build({
		entrypoints: [
			new URL("./verify-history-ledger.ts", import.meta.url).pathname,
		],
		target: "bun",
		minify: false,
	});
	if (!build.success || build.outputs.length !== 1)
		throw new Error("Could not bundle offline ledger verifier");
	await write(
		"verify-ledger.js",
		new Uint8Array(await build.outputs[0]!.arrayBuffer()),
		{
			table: null,
			source: "verifier",
			rows: null,
			from: null,
			to: null,
		},
	);
	await write("verify.py", params.verifier, {
		table: null,
		source: "verifier",
		rows: null,
		from: null,
		to: null,
	});
	const manifest = {
		format: "tedix-history-pack/v1",
		organization,
		from,
		to,
		startedAt,
		finishedAt: new Date().toISOString(),
		prefix,
		consistency:
			"Postgres pages follow each table's key and logs databases a rowid high water; collection interval, not a cross-store snapshot. Copies and conflicting versions are retained. Counts are physical rows, not unique events.",
		exclusions: [
			"Platform-only cron/workflow rows and platform call costs",
			"Business-state tables outside the declared history inventory",
		],
		indirectOwnership:
			"Postgres and logs database artifacts/usage use the organization's current skill_runs/tedis IDs in Postgres; R2 uses the organization prefix recorded at archival time. Rows with deleted parents cannot be attributed from the logs databases alone.",
		ledger: {
			...ledger,
			keyProvenance:
				params.ledgerKeyProvenance ??
				"Operator-supplied SPKI keys; independent source not recorded. Embedded bundle keys are not trusted.",
		},
		tables: [...HISTORY_TABLES, auditTable],
		stores: [MAIN_SOURCE, ...logs.map((store) => store.binding)],
		scans,
		files,
	};
	const bytes = new TextEncoder().encode(
		JSON.stringify(manifest, null, 2) + "\n",
	);
	await writeFile(join(params.output, "manifest.json"), bytes, {
		mode: 0o600,
		flag: "wx",
	});
	await bucket.put(prefix + "manifest.json", bytes);
	if (sha256(await bucket.get(prefix + "manifest.json")) !== sha256(bytes))
		throw new Error("Manifest read-back mismatch");
	return {
		manifestKey: prefix + "manifest.json",
		manifestSha256: sha256(bytes),
		files: files.length,
		rows: scans.reduce((sum, scan) => sum + scan.rows, 0),
	};
}

/**
 * Read-only D1 REST reads that wait out 429, 5xx and a dropped connection,
 * and refuse any write.
 */
export function d1RestReader(target: {
	accountId: string;
	apiToken: string;
	databaseId: string;
	binding: string;
	caller: string;
}): HistoryRead {
	const { binding, ...request } = target;
	return async (sql, params) => {
		// The D1 REST API answers bursts with 429; the export's back-to-back
		// scans hit it after a few pages (21 Nov 2026). A dropped connection
		// ended the 4 Dec 2026 nightly lake run after 2,650 reads. Wait and resend.
		let response = await remoteD1QueryRest({ ...request, sql, params });
		for (const waitMs of [1_000, 2_000, 5_000, 10_000, 20_000, 30_000]) {
			// Status 0 is a dropped connection; an answer without a result
			// envelope was cut off while its body was read.
			const { status } = response;
			const dropped = status === 0 || response.result === undefined;
			if (!dropped && status !== 429 && status < 500) break;
			await Bun.sleep(waitMs);
			response = await remoteD1QueryRest({ ...request, sql, params });
		}
		const result = response.result as {
			success: boolean;
			results: HistoryRow[];
			meta?: { rows_written?: number };
		}[];
		if (
			!response.ok ||
			!Array.isArray(result) ||
			result.length !== 1 ||
			result[0]?.success !== true ||
			!Array.isArray(result[0].results) ||
			result[0].meta?.rows_written
		)
			throw new Error(
				`History read failed for ${binding} (${response.status})`,
			);
		return result[0].results;
	};
}

/** Read the core Postgres database, each statement in a read-only transaction. */
export function postgresReader(client: SQL): HistoryRead {
	return (query, params) =>
		resend(() =>
			client.begin("read only", (tx) => tx.unsafe<HistoryRow[]>(query, params)),
		);
}

/** Parse a binding-to-database-UUID map such as HISTORY_D1_DATABASES. */
export function parseD1Targets(name: string, value: string) {
	const targets = JSON.parse(value) as Record<string, string>;
	if (
		!targets ||
		Array.isArray(targets) ||
		Object.values(targets).some(
			(id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id),
		) ||
		new Set(Object.values(targets)).size !== Object.keys(targets).length
	)
		throw new Error(`${name} must map distinct bindings to database UUIDs`);
	return targets;
}

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`Set ${name} from the authorized installation`);
	return value;
}

async function main() {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			organization: { type: "string" },
			from: { type: "string" },
			to: { type: "string" },
			output: { type: "string" },
		},
		strict: true,
	});
	if (!values.organization || !values.from || !values.to || !values.output)
		throw new Error(
			"Usage: bun scripts/db/history-export.ts --organization <id> --from <ISO> --to <ISO-exclusive> --output <new-directory>",
		);
	const accountId = required("CLOUDFLARE_ACCOUNT_ID");
	if (!/^[a-f0-9]{32}$/.test(accountId))
		throw new Error("Invalid Cloudflare account ID");
	const apiToken = required("CLOUDFLARE_API_TOKEN");
	const targets = parseD1Targets(
		"HISTORY_D1_DATABASES",
		required("HISTORY_D1_DATABASES"),
	);
	if ("DB" in targets)
		throw new Error(
			"HISTORY_D1_DATABASES takes logs bindings only; main rows come from HISTORY_POSTGRES_READ_URL",
		);
	const logs = Object.entries(targets)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([binding, databaseId]) => ({
			binding,
			read: d1RestReader({
				accountId,
				apiToken,
				databaseId,
				binding,
				caller: "scripts/db/history-export.ts",
			}),
		}));
	const postgres = new SQL(required("HISTORY_POSTGRES_READ_URL"), {
		adapter: "postgres",
		max: 1,
	});
	// The jurisdiction endpoint refuses buckets outside EU; no global fallback.
	const client = new S3Client({
		endpoint: `https://${accountId}.eu.r2.cloudflarestorage.com`,
		region: "auto",
		bucket: required("HISTORY_R2_BUCKET"),
		accessKeyId: required("AWS_ACCESS_KEY_ID"),
		secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
	});
	const bucket = createHistoryBucket(client);
	const verifier = new Uint8Array(
		await readFile(new URL("./verify-history-pack.py", import.meta.url)),
	);
	try {
		const receipt = await exportHistory({
			organization: values.organization,
			from: values.from,
			to: values.to,
			output: values.output,
			main: postgresReader(postgres),
			logs,
			bucket,
			verifier,
			ledgerKeys: process.env.HISTORY_LEDGER_KEYS
				? JSON.parse(process.env.HISTORY_LEDGER_KEYS)
				: {},
			ledgerKeyProvenance: process.env.HISTORY_LEDGER_KEY_PROVENANCE,
		});
		console.log(JSON.stringify(receipt));
	} finally {
		await postgres.close();
	}
}

if (import.meta.main) await main();
