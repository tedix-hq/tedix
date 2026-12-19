/**
 * Deletion ledger switch checks and rollback (DELETION_LEDGER_STORE).
 *
 *   bun scripts/db/ledger-switch.ts capture <out.json>
 *     Paced, serial keyset read of the six ledger tables from production D1
 *     (pages of 500 by rowid, 1 s apart) through the audited remote-D1 path.
 *   bun scripts/db/ledger-switch.ts parity <capture.json>
 *     Compares the capture with the Postgres rows core-copy serves at
 *     GET /ledger-rows, per table and organization, in both directions.
 *   bun scripts/db/ledger-switch.ts rollback [--apply]
 *     Upserts every Postgres ledger row back into D1 (Postgres wins, nothing
 *     is deleted). Without --apply it prints the statement count only.
 *
 * Needs CORE_COPY_URL, CORE_COPY_ADMIN_TOKEN and LEDGER_D1_DATABASE_ID (the
 * shared main D1 database UUID) in the environment.
 */
import { readFileSync, writeFileSync } from "node:fs";
import {
	inlineStatement,
	LEDGER_TABLES,
	ledgerParity,
	readAllLedgerRows,
	rollbackStatements,
	type LedgerRowsPage,
} from "../../apps/core-copy/src/ledger-rows.ts";
import { remoteD1CfQuery } from "../lib/remote-d1.ts";

type Row = Record<string, unknown>;
const PAUSE_MS = 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

async function d1(sql: string) {
	const [result] = await remoteD1CfQuery({
		databaseId: required("LEDGER_D1_DATABASE_ID"),
		sql,
		caller: "scripts/db/ledger-switch",
	});
	return result!.results;
}

function coreCopyPage(
	table: string,
	after: Row | null,
): Promise<LedgerRowsPage> {
	const url = new URL("/ledger-rows", required("CORE_COPY_URL"));
	url.searchParams.set("table", table);
	if (after) url.searchParams.set("after", JSON.stringify(after));
	return fetch(url, {
		headers: { authorization: `Bearer ${required("CORE_COPY_ADMIN_TOKEN")}` },
		redirect: "error",
	}).then(async (response) => {
		if (!response.ok)
			throw new Error(`ledger-rows ${table}: HTTP ${response.status}`);
		return (await response.json()) as LedgerRowsPage;
	});
}

async function capture(out: string) {
	const tables: Record<string, { highWater: number; rows: Row[] }> = {};
	for (const table of LEDGER_TABLES) {
		const top = await d1(
			`SELECT rowid AS r FROM "${table}" ORDER BY rowid DESC LIMIT 1`,
		);
		const highWater = Number(top[0]?.r ?? 0);
		const rows: Row[] = [];
		let after = 0;
		while (after < highWater) {
			await sleep(PAUSE_MS);
			const page = await d1(
				`SELECT rowid AS __copy_rowid, * FROM "${table}" WHERE rowid > ${after} AND rowid <= ${highWater} ORDER BY rowid LIMIT 500`,
			);
			if (!page.length) break;
			rows.push(...page.map(({ __copy_rowid: _, ...row }) => row));
			after = Number(page.at(-1)!.__copy_rowid);
		}
		tables[table] = { highWater, rows };
		await sleep(PAUSE_MS);
	}
	writeFileSync(
		out,
		JSON.stringify({ capturedAt: new Date().toISOString(), tables }),
		{ mode: 0o600 },
	);
	console.log(
		JSON.stringify(
			Object.fromEntries(
				Object.entries(tables).map(([table, v]) => [table, v.rows.length]),
			),
		),
	);
}

const [command, arg] = process.argv.slice(2);
if (command === "capture" && arg) await capture(arg);
else if (command === "parity" && arg) {
	const file = JSON.parse(readFileSync(arg, "utf8")) as {
		tables: Record<string, { rows: Row[] }>;
	};
	const d1Rows = Object.fromEntries(
		Object.entries(file.tables).map(([table, v]) => [table, v.rows]),
	);
	const report = ledgerParity(d1Rows, await readAllLedgerRows(coreCopyPage));
	console.log(JSON.stringify(report, null, 1));
} else if (command === "rollback") {
	const statements = rollbackStatements(await readAllLedgerRows(coreCopyPage));
	console.log(
		JSON.stringify({ statements: statements.length, apply: arg === "--apply" }),
	);
	if (arg === "--apply")
		for (let i = 0; i < statements.length; i += 50) {
			await d1(
				statements
					.slice(i, i + 50)
					.map(inlineStatement)
					.join(";\n"),
			);
			await sleep(PAUSE_MS);
		}
} else
	throw new Error(
		"usage: ledger-switch capture <out.json> | parity <capture.json> | rollback [--apply]",
	);
