#!/usr/bin/env bun
/**
 * Drain a `SECRETS_MASTER_KEY` rotation window.
 *
 * `splitMasterKeys` (packages/db/src/utils/secrets-key-derivation.ts) lets the
 * secret hold a comma-separated list: index 0 encrypts, every entry decrypts.
 * This script finds rows still encrypted under an older entry, re-encrypts
 * them under index 0 and writes them back, so the older entries can be dropped.
 *
 *   SECRETS_MASTER_KEY='<new>,<old>' CORE_DATABASE_URL=... \
 *     bun scripts/secrets/rotate-master-key.ts [--apply] [--limit N]
 *
 * Both values come from the environment only, so they never land in shell
 * history. The default is a dry run in read-only transactions that classifies
 * every row and prints counts, never plaintext, key material or ciphertext.
 * Row ids are printed only for unreadable rows.
 *
 * Writes are optimistic (`WHERE id = $2 AND encrypted_value = $3`): a row that
 * changed between read and write is skipped, not clobbered. The `key_version` column is a value revision counter, not a
 * key id, so it is left alone.
 */

import {
	decryptAppSecret,
	decryptBrowserSignIn,
	decryptCatalogAppSecret,
	decryptSecret,
	decryptTediSecret,
	encryptAppSecret,
	encryptBrowserSignIn,
	encryptCatalogAppSecret,
	encryptSecret,
	encryptTediSecret,
} from "../../packages/db/src/utils/secrets-encryption";
import { splitMasterKeys } from "../../packages/db/src/utils/secrets-key-derivation";
import { type CoreQuery, withCorePostgres } from "../lib/core-postgres.ts";

// ---------------------------------------------------------------------------
// Table inventory: every column holding a master-key-encrypted value, with the
// derive function (HKDF info label) and the salt column each one uses.
// ---------------------------------------------------------------------------

type Codec = {
	readonly decrypt: (
		key: string,
		salt: string,
		value: string,
	) => Promise<string>;
	readonly encrypt: (
		key: string,
		salt: string,
		plaintext: string,
	) => Promise<string>;
};

export type EncryptedTable = {
	readonly table: string;
	/** A column, or an SQL expression over the row's columns. */
	readonly saltColumn: string;
	readonly valueColumn: string;
	readonly codec: Codec;
};

export const ENCRYPTED_TABLES: readonly EncryptedTable[] = [
	{
		table: "organization_secrets",
		saltColumn: "organization_id",
		valueColumn: "encrypted_value",
		codec: { decrypt: decryptSecret, encrypt: encryptSecret },
	},
	{
		table: "app_secrets",
		saltColumn: "app_id",
		valueColumn: "encrypted_value",
		codec: { decrypt: decryptAppSecret, encrypt: encryptAppSecret },
	},
	{
		table: "tedi_secrets",
		saltColumn: "tedi_id",
		valueColumn: "encrypted_value",
		codec: { decrypt: decryptTediSecret, encrypt: encryptTediSecret },
	},
	{
		table: "catalog.app_catalog",
		saltColumn: "id",
		valueColumn: "scan_auth_headers",
		codec: {
			decrypt: decryptCatalogAppSecret,
			encrypt: encryptCatalogAppSecret,
		},
	},
	{
		// Webhook signing secrets of provider event channels, for as long as a
		// channel can still receive events.
		table: "provider_event_channels",
		saltColumn: "organization_id",
		valueColumn: "signing_secret_ciphertext",
		codec: { decrypt: decryptSecret, encrypt: encryptSecret },
	},
	{
		// Site sign-ins people kept from the cloud browser.
		table: "browser_sign_ins",
		saltColumn: "organization_id || ':' || user_id || ':' || site",
		valueColumn: "encrypted_state",
		codec: { decrypt: decryptBrowserSignIn, encrypt: encryptBrowserSignIn },
	},
];

// ---------------------------------------------------------------------------
// SQL (the only place statements are built)
// ---------------------------------------------------------------------------

/** Keyset page size. Each row is a small base64 string. */
export const PAGE_SIZE = 200;

function selectPageSql(spec: EncryptedTable): string {
	return (
		`SELECT id, ${spec.saltColumn} AS salt, ${spec.valueColumn} AS value ` +
		`FROM ${spec.table} WHERE ${spec.valueColumn} IS NOT NULL ` +
		`AND ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $2`
	);
}

function updateRowSql(spec: EncryptedTable): string {
	return (
		`UPDATE ${spec.table} SET ${spec.valueColumn} = $1 ` +
		`WHERE id = $2 AND ${spec.valueColumn} = $3 RETURNING id`
	);
}

export type EncryptedRow = {
	readonly id: string;
	readonly salt: string;
	readonly value: string;
};

export async function* readRows(
	query: CoreQuery,
	spec: EncryptedTable,
	limit: number | null,
): AsyncGenerator<EncryptedRow> {
	let afterId: string | null = null;
	let seen = 0;
	while (limit === null || seen < limit) {
		const pageLimit =
			limit === null ? PAGE_SIZE : Math.min(PAGE_SIZE, limit - seen);
		const rows: Record<string, unknown>[] = await query(selectPageSql(spec), [
			afterId,
			pageLimit,
		]);
		for (const raw of rows) {
			const id = raw["id"];
			const salt = raw["salt"];
			const value = raw["value"];
			if (
				typeof id !== "string" ||
				typeof salt !== "string" ||
				typeof value !== "string"
			) {
				throw new Error(`${spec.table}: unexpected row shape`);
			}
			yield { id, salt, value };
			afterId = id;
			seen += 1;
		}
		if (rows.length < pageLimit) return;
	}
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export type Classified =
	| { readonly kind: "current"; readonly row: EncryptedRow }
	| {
			readonly kind: "stale";
			readonly row: EncryptedRow;
			readonly keyIndex: number;
			readonly plaintext: string;
	  }
	| { readonly kind: "unreadable"; readonly row: EncryptedRow };

/** Try each key in order; the first that authenticates names the row's key. */
export async function classifyRow(
	keys: readonly string[],
	codec: Codec,
	row: EncryptedRow,
): Promise<Classified> {
	for (const [keyIndex, key] of keys.entries()) {
		let plaintext: string;
		try {
			plaintext = await codec.decrypt(key, row.salt, row.value);
		} catch {
			continue;
		}
		return keyIndex === 0
			? { kind: "current", row }
			: { kind: "stale", row, keyIndex, plaintext };
	}
	return { kind: "unreadable", row };
}

export type TableReport = {
	readonly table: string;
	total: number;
	current: number;
	/** Rows readable only with an older key, by key index. */
	readonly staleByKey: Record<number, number>;
	readonly unreadableIds: string[];
	/** Apply only. */
	rewritten: number;
	skipped: number;
};

export type RotateOptions = {
	readonly keys: readonly string[];
	readonly apply: boolean;
	readonly limit: number | null;
	readonly tables?: readonly EncryptedTable[];
};

export async function rotateTable(
	query: CoreQuery,
	spec: EncryptedTable,
	options: RotateOptions,
): Promise<TableReport> {
	const report: TableReport = {
		table: spec.table,
		total: 0,
		current: 0,
		staleByKey: {},
		unreadableIds: [],
		rewritten: 0,
		skipped: 0,
	};
	const primary = options.keys[0];
	if (primary === undefined) throw new Error("No master key configured");

	for await (const row of readRows(query, spec, options.limit)) {
		report.total += 1;
		const classified = await classifyRow(options.keys, spec.codec, row);
		if (classified.kind === "current") {
			report.current += 1;
			continue;
		}
		if (classified.kind === "unreadable") {
			report.unreadableIds.push(row.id);
			continue;
		}
		report.staleByKey[classified.keyIndex] =
			(report.staleByKey[classified.keyIndex] ?? 0) + 1;
		if (!options.apply) continue;
		const next = await spec.codec.encrypt(
			primary,
			row.salt,
			classified.plaintext,
		);
		const updated = await query(updateRowSql(spec), [next, row.id, row.value]);
		if (updated.length === 1) report.rewritten += 1;
		else report.skipped += 1;
	}
	return report;
}

export async function rotateAll(
	query: CoreQuery,
	options: RotateOptions,
): Promise<TableReport[]> {
	const reports: TableReport[] = [];
	for (const spec of options.tables ?? ENCRYPTED_TABLES) {
		reports.push(await rotateTable(query, spec, options));
	}
	return reports;
}

export function renderReport(
	reports: readonly TableReport[],
	apply: boolean,
): string {
	const lines: string[] = [];
	for (const r of reports) {
		const stale = Object.entries(r.staleByKey)
			.map(([index, count]) => `key[${index}]=${String(count)}`)
			.join(", ");
		lines.push(
			`${r.table}: total=${String(r.total)} current=${String(r.current)} stale=${String(Object.values(r.staleByKey).reduce((a, b) => a + b, 0))}${stale ? ` (${stale})` : ""} unreadable=${String(r.unreadableIds.length)}`,
		);
		if (apply) {
			lines.push(
				`  rewritten=${String(r.rewritten)} skipped(concurrent change)=${String(r.skipped)}`,
			);
		}
		for (const id of r.unreadableIds) lines.push(`  unreadable id: ${id}`);
	}
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export type CliArgs = {
	readonly apply: boolean;
	readonly limit: number | null;
};

export function parseCli(argv: readonly string[]): CliArgs {
	let apply = false;
	let limit: number | null = null;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		if (arg === "--apply") apply = true;
		else if (arg === "--limit") {
			const value = argv[(i += 1)] ?? "";
			limit = Number(value);
			if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit <= 0)
				throw new Error("--limit must be a positive safe integer");
		} else throw new Error(`Unknown argument: ${arg}`);
	}
	return { apply, limit };
}

async function main(): Promise<void> {
	const args = parseCli(process.argv.slice(2));
	const masterKey = process.env["SECRETS_MASTER_KEY"];
	if (!masterKey) throw new Error("SECRETS_MASTER_KEY is not set");
	const keys = splitMasterKeys(masterKey);
	const reports = await withCorePostgres(
		{ write: args.apply },
		(query, target) => {
			console.log(
				`${args.apply ? "APPLY" : "DRY RUN"}: ${String(keys.length)} key(s), database ${target}`,
			);
			if (keys.length === 1 && args.apply) {
				console.log("Only one key configured; nothing can be stale.");
			}
			return rotateAll(query, { keys, ...args });
		},
	);
	console.log(renderReport(reports, args.apply));
	const unreadable = reports.reduce((n, r) => n + r.unreadableIds.length, 0);
	if (unreadable > 0) process.exitCode = 2;
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
