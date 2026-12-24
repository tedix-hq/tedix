/**
 * Counts `session_entries` tables in every stored AgentTediDO of the current
 * namespace, including retired and non-routable ones, without waking any.
 *
 * Uses Cloudflare's Durable Object database export, which reads persisted
 * snapshots and runs no object code. Each export is a full tenant database: it
 * is written to a private temporary directory, counted and deleted before the
 * next one. Only totals are printed. Needs a `cf` login or token with Editor
 * on the runtime Worker. Exports lag recent writes, so compare after the
 * release is live and the stores are idle.
 *
 * Usage: bun scripts/census-tedi-session-stores.ts
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionEntriesStoreMigrations } from "../packages/db/src/session-entries-store/migrations";

const CLASS_NAME = "AgentTediDO";
const LIST_LIMIT = 10_000;
// The export API allows 10 starts in any 60 seconds.
const EXPORT_INTERVAL_MS = 6_500;
const BASELINE = Object.keys(sessionEntriesStoreMigrations).sort()[0]!;

function cf(args: string[]): unknown {
	const output = execFileSync("cf", args, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return JSON.parse(output);
}

function items(json: unknown): Array<Record<string, unknown>> {
	const list = Array.isArray(json)
		? json
		: (json as { result?: unknown } | null)?.result;
	if (!Array.isArray(list)) throw new Error("Unexpected cf listing output");
	return list as Array<Record<string, unknown>>;
}

export function inspectSessionStore(file: string) {
	const db = new Database(file);
	try {
		const has = (table: string) =>
			db
				.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
				.get(table) !== null;
		if (!has("session_entries")) return { state: "no_table", entries: 0 };
		const { n } = db
			.query("SELECT count(*) AS n FROM session_entries")
			.get() as { n: number };
		const current =
			has("__drizzle_migrations") &&
			db
				.query("SELECT 1 FROM __drizzle_migrations WHERE name=?")
				.get(BASELINE) !== null;
		return { state: current ? "current" : "predates_chain", entries: n };
	} finally {
		db.close();
	}
}

async function main() {
	const namespaces: Array<Record<string, unknown>> = [];
	for (let page = 1; ; page++) {
		const batch = items(
			cf([
				"durable-objects",
				"namespaces",
				"list",
				"--page",
				String(page),
				"--per-page",
				"100",
			]),
		);
		namespaces.push(
			...batch.filter((namespace) => namespace.class === CLASS_NAME),
		);
		if (batch.length < 100) break;
	}
	if (namespaces.length !== 1)
		throw new Error(
			`Expected one ${CLASS_NAME} namespace, found ${namespaces.length}`,
		);
	const namespaceId = String(namespaces[0]!.id);
	const listed = items(
		cf([
			"durable-objects",
			"namespaces",
			"objects",
			"list",
			"--id",
			namespaceId,
			"--limit",
			String(LIST_LIMIT),
		]),
	);
	const stored = listed.filter((object) => object.hasStoredData === true);
	const counts = {
		namespaceObjects: listed.length,
		objectsWithStorage: stored.length,
		storesRead: 0,
		storesUnread: 0,
		storesWithoutSessionTable: 0,
		storesCurrent: 0,
		storesPredatingChain: 0,
		sessionEntries: 0,
		entriesInPredatingStores: 0,
	};
	for (const [index, object] of stored.entries()) {
		if (index > 0) await Bun.sleep(EXPORT_INTERVAL_MS);
		const directory = mkdtempSync(join(tmpdir(), "tedix-session-census-"));
		try {
			const file = join(directory, "store.sqlite");
			const exported = cf([
				"durable-objects",
				"export",
				"--namespace-id",
				namespaceId,
				"--id",
				String(object.id),
				"--output",
				file,
			]) as { incomplete?: unknown };
			if (exported.incomplete !== false) throw new Error("incomplete");
			const store = inspectSessionStore(file);
			counts.storesRead++;
			counts.sessionEntries += store.entries;
			if (store.state === "no_table") counts.storesWithoutSessionTable++;
			else if (store.state === "current") counts.storesCurrent++;
			else {
				counts.storesPredatingChain++;
				counts.entriesInPredatingStores += store.entries;
			}
		} catch {
			// The error text can carry the object id; report only the count.
			counts.storesUnread++;
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	}
	const complete = listed.length < LIST_LIMIT && counts.storesUnread === 0;
	console.log(JSON.stringify({ ...counts, complete }, null, 2));
	if (!complete) process.exitCode = 1;
}

if (import.meta.main) await main();
