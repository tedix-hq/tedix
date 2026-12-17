import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";

const TABLES = ["d1_migrations", "tedix_drizzle_migrations"] as const;
const MAX_ROWS = 5_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Same pause the paced D1 exporter keeps between production statements. */
export const D1_STATEMENT_PAUSE_MS = 1000;
const READ_TIMEOUT_MS = 30_000;
const CELL = z.union([z.string(), z.number(), z.null(), z.array(z.number())]);
const QueryResponse = z.object({
	success: z.literal(true),
	result: z.tuple([
		z.object({
			success: z.literal(true),
			results: z.array(z.record(z.string(), CELL)),
		}),
	]),
});

export const D1_MIGRATION_EVIDENCE_POLICY = "d1-migration-evidence";

export const D1MigrationEvidencePolicy = z.strictObject({
	checkWorkItemId: z.uuid(),
	archiveWorkItemId: z.uuid(),
	archiveEvidenceId: z.uuid(),
	archiveSha256: z.string().regex(/^[a-f0-9]{64}$/),
	accountId: z.string().regex(/^[a-f0-9]{32}$/),
	databaseId: z.uuid(),
	d1CredentialRef: z.string().min(1).max(128),
	r2CredentialRef: z.string().min(1).max(128),
});

/** Work evidence pins the key. Retain the literal separators required by R2. */
export function archiveObjectPath(uri: string) {
	const match =
		/^r2:\/\/([a-z0-9][a-z0-9-]{1,61}[a-z0-9])\/([^?#]{1,1024})$/.exec(uri);
	if (!match?.[1] || !match[2]) return null;
	const [, bucket, key] = match;
	const segments = key.split("/");
	if (segments.some((part) => !part || part === "." || part === ".."))
		return null;
	return `/r2/buckets/${bucket}/objects/${segments.map(encodeURIComponent).join("/")}`;
}

async function providerBytes(url: string, init: RequestInit) {
	const response = await fetch(url, { ...init, redirect: "manual" });
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new Error(`Cloudflare read failed (HTTP ${response.status})`);
	}
	const bytes = await readBytesCapped(response, MAX_BODY_BYTES);
	if (bytes === null)
		throw new Error("Cloudflare evidence exceeds the read limit");
	return bytes;
}

export async function readMigrationEvidence(params: {
	policy: z.infer<typeof D1MigrationEvidencePolicy>;
	archivePath: string;
	d1Token: string;
	r2Token: string;
	pauseMs?: number;
	sleep?: (ms: number) => Promise<void>;
}) {
	const { policy, archivePath, d1Token, r2Token } = params;
	const pauseMs = params.pauseMs ?? D1_STATEMENT_PAUSE_MS;
	const sleep =
		params.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	const account = `https://api.cloudflare.com/client/v4/accounts/${policy.accountId}`;
	const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
	let statements = 0;
	const query = async (sql: string) => {
		// One statement at a time, paced, so production D1 never sees a burst.
		if (statements++ > 0) await sleep(pauseMs);
		const bytes = await providerBytes(
			// remote-d1: fixed read-only ledger SELECTs; the caller records actor, Attempt and time as Work evidence.
			`${account}/d1/database/${policy.databaseId}/query`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${d1Token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ sql }),
				signal,
			},
		);
		return QueryResponse.parse(JSON.parse(new TextDecoder().decode(bytes)))
			.result[0].results;
	};
	const readLedgers = async () => {
		const schemas = await query(
			"SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name IN ('d1_migrations', 'tedix_drizzle_migrations')",
		);
		const readLedger = async (table: (typeof TABLES)[number]) => {
			const definition = schemas.find((row) => row.name === table);
			if (!definition) return { present: false as const };
			if (typeof definition.sql !== "string")
				throw new Error("Missing ledger schema");
			const rows = await query(
				`SELECT * FROM "${table}" ORDER BY id LIMIT ${MAX_ROWS + 1}`,
			);
			if (rows.length > MAX_ROWS)
				throw new Error("Ledger exceeds the read limit");
			return {
				present: true as const,
				schema: definition.sql,
				rowCount: rows.length,
				rowsSha256: await sha256Hex(stableStringify(rows)),
			};
		};
		const legacy = await readLedger(TABLES[0]);
		const current = await readLedger(TABLES[1]);
		return { d1_migrations: legacy, tedix_drizzle_migrations: current };
	};
	const archiveAbort = new AbortController();
	const [ledgers, archiveBytes] = await Promise.all([
		readLedgers().catch((error) => {
			archiveAbort.abort(error);
			throw error;
		}),
		providerBytes(`${account}${archivePath}`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${r2Token}`,
				"cf-r2-jurisdiction": "eu",
			},
			signal: AbortSignal.any([signal, archiveAbort.signal]),
		}),
	]);
	return {
		ledgers,
		archive: {
			sourceEvidenceId: policy.archiveEvidenceId,
			jurisdiction: "eu" as const,
			sha256: await sha256Hex(archiveBytes),
			expectedSha256: policy.archiveSha256,
		},
	};
}
