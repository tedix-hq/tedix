#!/usr/bin/env bun

/**
 * Database access boundary (`bun run lint:db-access`): shared D1 statements live
 * in `packages/db`; application code neither builds Drizzle statements nor runs
 * raw D1 SQL except in storage owners listed in `scripts/db-access-exceptions.json`.
 * Durable Object-local SQLite is out of scope unless it uses a Drizzle adapter,
 * which must be recorded as `do-local-sqlite`. Also enforces the Drizzle package rules.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { detachedGitEnv } from "./oss/git-env.ts";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const MANIFEST_PATH = join(REPO_ROOT, "scripts/db-access-exceptions.json");

export type StoragePlane =
	| "platform-d1"
	| "edge-enforcement-d1"
	| "app-owned-d1-adapter"
	| "provisioning-control-plane"
	| "runtime-enforcement-d1"
	| "do-local-sqlite";

export type ExceptionDisposition = "approved";

export type DrizzleException = {
	storagePlane: StoragePlane;
	disposition: ExceptionDisposition;
	owner: string;
	binding: string;
	reason: string;
};

export type DirectD1Exception = {
	storagePlane: Exclude<StoragePlane, "do-local-sqlite">;
	disposition: ExceptionDisposition;
	owner: string;
	binding: string;
	reason: string;
};

export type DbAccessManifest = {
	drizzleOutsideDb: Record<string, DrizzleException>;
	directD1: Record<string, DirectD1Exception>;
};

export type SourceFile = { path: string; text: string };

const SOURCE_FILE_RE = /\.[cm]?[tj]sx?$/;
const TEST_FILE_RE =
	/(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|(?:^|\/)test-[^/]+\.[cm]?[tj]sx?$|\.(?:test|spec)\.[cm]?[tj]sx?$/;
const DRIZZLE_IMPORT_RE =
	/(?:from\s+["']|import\s*\(\s*["'])drizzle-orm(?:\/[a-z0-9-]+)?["']/g;
const DB_BUILDING_SURFACE_IMPORT_RE =
	/(?:from\s+["']|import\s*\(\s*["'])@tedix\/db\/(?:client|schema(?:\/[a-z0-9-]+)?)["']/g;

// Covers the normal DbClient names used in app code. Drizzle imports are also
// detected independently, so a renamed receiver cannot create an unregistered
// storage owner. Counts are diagnostics, not allowances.
const DRIZZLE_BUILDER_RE =
	/\b(?:context\.db|db|[A-Za-z_$][\w$]*(?:Db|DB))\s*\.\s*(?:select|insert|update|delete|query|execute|batch)\s*(?:\(|\.)/g;

const PREPARE_RECEIVER_RE =
	/\b((?:this|[A-Za-z_$][\w$]*)(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*prepare\s*\(/g;
const PLATFORM_BINDING_CALL_RE =
	/\b(?:(?:(?:this\.)?env|c\.env|context\.env|params(?:\.[A-Za-z_$][\w$]*)*\.env)\.[A-Z][A-Z0-9_]*|bindings\.(?:platformDb|db|d1))\s*\.\s*(?:batch|exec|dump|withSession)\s*\(/g;
const D1_SESSION_CALL_RE = /\bd1\s*\.\s*withSession\s*\(/g;
const D1_ADAPTER_CLASS_RE = /\bclass\s+[A-Za-z_$][\w$]*D1[A-Za-z_$]*\b/;
const D1_ADAPTER_METHOD_RE =
	/^\s*(?:async\s+)?(?:prepare|batch|exec|dump|withSession)\s*(?:<[^>]+>)?\s*\(/gm;

function countMatches(text: string, pattern: RegExp): number {
	pattern.lastIndex = 0;
	return [...text.matchAll(pattern)].length;
}

/** Mask comments and string bodies while preserving positions and newlines. */
function maskNonCode(source: string): string {
	let state: "code" | "line" | "block" | "single" | "double" | "template" =
		"code";
	let escaped = false;
	let output = "";
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index] ?? "";
		const next = source[index + 1] ?? "";
		if (state === "code") {
			if (char === "/" && next === "/") {
				state = "line";
				output += "  ";
				index += 1;
			} else if (char === "/" && next === "*") {
				state = "block";
				output += "  ";
				index += 1;
			} else if (char === "'") {
				state = "single";
				output += " ";
			} else if (char === '"') {
				state = "double";
				output += " ";
			} else if (char === "`") {
				state = "template";
				output += " ";
			} else {
				output += char;
			}
			continue;
		}
		if (char === "\n") {
			output += "\n";
			if (state === "line") state = "code";
			continue;
		}
		if (state === "block" && char === "*" && next === "/") {
			output += "  ";
			index += 1;
			state = "code";
			continue;
		}
		if (state === "single" || state === "double" || state === "template") {
			const closing = state === "single" ? "'" : state === "double" ? '"' : "`";
			if (!escaped && char === closing) state = "code";
			escaped = !escaped && char === "\\";
			if (char !== "\\") escaped = false;
		}
		output += " ";
	}
	return output;
}

function maskComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
		.replace(
			/(^|[^:])\/\/[^\n]*/g,
			(line, prefix: string) =>
				prefix + " ".repeat(line.length - prefix.length),
		);
}

/**
 * Every production `.prepare()` is D1 unless the file talks to a different
 * SQLite entirely: `drizzle-orm/durable-sqlite`, or `node:sqlite`'s
 * `DatabaseSync`, which the migration-chain and live-drift tooling uses to
 * replay the reviewed migration files into an in-memory database. Neither
 * reaches the shared D1 this policy exists to protect, so counting them is a
 * violation that cannot be fixed by routing through `@tedix/db/queries/*` —
 * there is no D1 in the file to route.
 */
function countD1PrepareCalls(source: string, code: string): number {
	if (!source.includes("prepare")) return 0;
	if (source.includes("drizzle-orm/durable-sqlite")) return 0;
	if (/from\s+["']node:sqlite["']/.test(source)) return 0;
	return countMatches(code, PREPARE_RECEIVER_RE);
}

function countD1AdapterCalls(source: string): number {
	if (!D1_ADAPTER_CLASS_RE.test(source)) return 0;
	return countMatches(source, D1_ADAPTER_METHOD_RE);
}

function lineNumber(text: string, index: number): number {
	return text.slice(0, index).split("\n").length;
}

function isProductionSource(path: string): boolean {
	return (
		SOURCE_FILE_RE.test(path) &&
		!TEST_FILE_RE.test(path) &&
		!path.endsWith(".d.ts")
	);
}

function validateReason(
	section: string,
	path: string,
	entry: { reason?: unknown; storagePlane?: unknown; disposition?: unknown },
	failures: string[],
): void {
	if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
		failures.push(
			`${section}.${path}: exception reason must explain why the storage owner is approved.`,
		);
	}
	const planes: StoragePlane[] = [
		"platform-d1",
		"edge-enforcement-d1",
		"app-owned-d1-adapter",
		"provisioning-control-plane",
		"runtime-enforcement-d1",
		"do-local-sqlite",
	];
	if (!planes.includes(entry.storagePlane as StoragePlane)) {
		failures.push(`${section}.${path}: invalid or missing storagePlane.`);
	}
	if (entry.disposition !== "approved") {
		failures.push(`${section}.${path}: invalid or missing disposition.`);
	}
	const metadata = entry as { owner?: unknown; binding?: unknown };
	if (
		typeof metadata.owner !== "string" ||
		metadata.owner.trim() === "" ||
		!metadata.owner.includes(":")
	) {
		failures.push(
			`${section}.${path}: owner must identify an app/package and purpose (for example packages/db:billing-settlement).`,
		);
	}
	if (typeof metadata.binding !== "string" || metadata.binding.trim() === "") {
		failures.push(
			`${section}.${path}: binding must identify the concrete database receiver or adapter.`,
		);
	}
}

function validateSorted(
	section: string,
	record: Record<string, unknown>,
	failures: string[],
): void {
	const keys = Object.keys(record);
	const sorted = [...keys].sort();
	if (keys.some((key, index) => key !== sorted[index])) {
		failures.push(
			`${section}: manifest paths must remain lexicographically sorted for review.`,
		);
	}
}

export function analyzeDbAccessPolicy(
	files: SourceFile[],
	manifest: DbAccessManifest,
): string[] {
	const failures: string[] = [];
	const production = files.filter((file) => isProductionSource(file.path));

	const drizzleActual = new Map<
		string,
		{ importCalls: number; builderCalls: number }
	>();
	for (const file of production) {
		if (file.path.startsWith("packages/db/")) continue;
		const importCalls = countMatches(file.text, DRIZZLE_IMPORT_RE);
		// Builder counts are only used for files importing a DB building surface.
		if (!importCalls && !countMatches(file.text, DB_BUILDING_SURFACE_IMPORT_RE))
			continue;
		const code = maskNonCode(file.text);
		const builderCalls = countMatches(code, DRIZZLE_BUILDER_RE);
		if (importCalls || builderCalls)
			drizzleActual.set(file.path, { importCalls, builderCalls });
	}

	validateSorted("drizzleOutsideDb", manifest.drizzleOutsideDb, failures);
	for (const [path, entry] of Object.entries(manifest.drizzleOutsideDb)) {
		validateReason("drizzleOutsideDb", path, entry, failures);
		if (entry.storagePlane === "do-local-sqlite") {
			const file = production.find((candidate) => candidate.path === path);
			if (file && !file.text.includes("drizzle-orm/durable-sqlite")) {
				failures.push(
					`${path}: do-local-sqlite exception is invalid without a drizzle-orm/durable-sqlite import.`,
				);
			}
		}
		const actual = drizzleActual.get(path);
		if (!actual) {
			failures.push(
				`${path}: stale Drizzle exception; no app-layer import or builder remains.`,
			);
			continue;
		}
		drizzleActual.delete(path);
	}
	for (const [path, actual] of drizzleActual) {
		failures.push(
			`${path}: app-layer Drizzle access is not permitted (imports=${actual.importCalls}, builders=${actual.builderCalls}); move the statement to @tedix/db/queries/* or add a reviewed storage-plane exception.`,
		);
	}

	const directD1Actual = new Map<
		string,
		{ prepareCalls: number; bindingCalls: number; adapterCalls: number }
	>();
	for (const file of production) {
		const code = maskNonCode(file.text);
		const prepareCalls = countD1PrepareCalls(file.text, code);
		const bindingCalls =
			countMatches(code, PLATFORM_BINDING_CALL_RE) +
			countMatches(code, D1_SESSION_CALL_RE);
		const adapterCalls = countD1AdapterCalls(file.text);
		if (prepareCalls > 0 || bindingCalls > 0 || adapterCalls > 0) {
			directD1Actual.set(file.path, {
				prepareCalls,
				bindingCalls,
				adapterCalls,
			});
		}
	}

	validateSorted("directD1", manifest.directD1, failures);
	for (const [path, entry] of Object.entries(manifest.directD1)) {
		validateReason("directD1", path, entry, failures);
		if ((entry.storagePlane as StoragePlane) === "do-local-sqlite") {
			failures.push(
				`${path}: direct D1 exceptions cannot use the do-local-sqlite plane.`,
			);
		}
		const actual = directD1Actual.get(path);
		if (!actual) {
			failures.push(
				`${path}: stale direct-D1 exception; no raw binding call remains.`,
			);
			continue;
		}
		directD1Actual.delete(path);
	}
	for (const [path, actual] of directD1Actual) {
		failures.push(
			`${path}: direct D1 access is not permitted (prepare=${actual.prepareCalls}, binding=${actual.bindingCalls}, adapter=${actual.adapterCalls}); use @tedix/db/queries/* or add a reviewed storage-plane exception.`,
		);
	}

	return failures;
}

// ── Drizzle package architecture ────────────────────────────────────────────

/*
 * Structural guardrails for the shared Drizzle package.
 *
 * Query modules are leaf imports, not aggregation barrels. Persistence modules
 * return database-native rows/results and leave transport normalization to the
 * owning app. Persisted JSON must use a JSON-safe type rather than `unknown`.
 */
export type DbArchitectureSource = { path: string; text: string };

const QUERY_SOURCE_PREFIX = "packages/db/src/queries/";
const SCHEMA_SOURCE_PREFIX = "packages/db/src/schema/";
const QUERY_REEXPORT_RE =
	/\bexport\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+["']\.\//g;
const TRANSPORT_MAPPER_RE =
	/\b(?:function|const)\s+[A-Za-z_$][\w$]*(?:RowToContract|RowsToContract|ToContractRow)\b/g;
const DEPRECATED_GET_TABLE_COLUMNS_RE = /\bgetTableColumns\b/g;
const STANDALONE_DRIZZLE_ZOD_RE = /(?:from\s+|import\s*\()["']drizzle-zod["']/g;
const DOWNLOAD_ON_DEMAND_DRIZZLE_KIT_RE =
	/\b(?:bunx|bun\s+x|pnpm\s+dlx|yarn\s+dlx|npx\s+(?:-y|--yes))\s+(?:--\S+\s+)*drizzle-kit\b/g;
const UNSAFE_JSON_TYPE_RE =
	/\{\s*mode\s*:\s*["']json["']\s*\}\)\s*\.\$type<(?:(?!>\s*\(\s*\))[\s\S])*\bunknown\b(?:(?!>\s*\(\s*\))[\s\S])*>\s*\(\s*\)/g;

function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
		.replace(
			/(^|[^:])\/\/[^\n]*/g,
			(line, prefix: string) =>
				prefix + " ".repeat(line.length - prefix.length),
		);
}

export function analyzeDbArchitecture(files: DbArchitectureSource[]): string[] {
	const failures: string[] = [];
	const rootManifestFile = files.find((file) => file.path === "package.json");
	const dbManifestFile = files.find(
		(file) => file.path === "packages/db/package.json",
	);
	if (rootManifestFile && dbManifestFile) {
		const rootManifest = JSON.parse(rootManifestFile.text) as {
			catalog?: Record<string, string>;
		};
		const dbManifest = JSON.parse(dbManifestFile.text) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
		const ormVersion = rootManifest.catalog?.["drizzle-orm"];
		const kitVersion = dbManifest.devDependencies?.["drizzle-kit"];
		if (
			!ormVersion ||
			dbManifest.dependencies?.["drizzle-orm"] !== "catalog:" ||
			kitVersion !== ormVersion
		) {
			failures.push(
				"package.json + packages/db/package.json: drizzle-orm must use the exact root catalog pin and drizzle-kit must match it exactly.",
			);
		}
	}
	const splitQueryDomains = new Set(
		files
			.map((file) => file.path)
			.filter((path) => path.startsWith(QUERY_SOURCE_PREFIX))
			.map((path) => path.slice(QUERY_SOURCE_PREFIX.length).split("/"))
			.filter((parts) => parts.length > 1)
			.map(([domain]) => domain),
	);

	for (const file of files) {
		for (const match of file.text.matchAll(DOWNLOAD_ON_DEMAND_DRIZZLE_KIT_RE)) {
			failures.push(
				`${file.path}:${lineNumber(file.text, match.index ?? 0)} uses download-on-demand Drizzle Kit; run the project-installed pinned binary instead.`,
			);
		}

		if (file.path === "packages/db/package.json") {
			const manifest = JSON.parse(file.text) as {
				exports?: Record<string, unknown>;
			};
			if (manifest.exports && "./queries" in manifest.exports) {
				failures.push(
					`${file.path}: the aggregate ./queries package export is forbidden; expose exact query leaves.`,
				);
			}
			continue;
		}
		if (!file.path.endsWith(".ts") || file.path.endsWith(".test.ts")) continue;
		const source = stripComments(file.text);
		const queryRelativePath = file.path.startsWith(QUERY_SOURCE_PREFIX)
			? file.path.slice(QUERY_SOURCE_PREFIX.length)
			: undefined;
		if (
			queryRelativePath &&
			!queryRelativePath.includes("/") &&
			splitQueryDomains.has(queryRelativePath.slice(0, -3))
		) {
			failures.push(
				`${file.path}: a root query module cannot coexist with its split domain folder; consumers must import capability leaves.`,
			);
		}

		if (
			file.path === `${QUERY_SOURCE_PREFIX}index.ts` ||
			(file.path.startsWith(QUERY_SOURCE_PREFIX) &&
				file.path.endsWith("/index.ts"))
		) {
			failures.push(
				`${file.path}: query index modules are forbidden; expose and import direct leaf modules.`,
			);
		}

		if (file.path.startsWith(QUERY_SOURCE_PREFIX)) {
			for (const match of source.matchAll(QUERY_REEXPORT_RE)) {
				failures.push(
					`${file.path}:${lineNumber(source, match.index ?? 0)} re-exports a sibling query module; import the owning leaf module directly instead of creating a domain barrel.`,
				);
			}
			for (const match of source.matchAll(TRANSPORT_MAPPER_RE)) {
				failures.push(
					`${file.path}:${lineNumber(source, match.index ?? 0)} defines a DB-to-contract mapper; return persistence rows/results and normalize in the owning app.`,
				);
			}
		}

		for (const match of source.matchAll(DEPRECATED_GET_TABLE_COLUMNS_RE)) {
			failures.push(
				`${file.path}:${lineNumber(source, match.index ?? 0)} uses deprecated getTableColumns(); Drizzle v1 uses getColumns().`,
			);
		}

		for (const match of source.matchAll(STANDALONE_DRIZZLE_ZOD_RE)) {
			failures.push(
				`${file.path}:${lineNumber(source, match.index ?? 0)} imports standalone drizzle-zod; Drizzle v1 validators live at drizzle-orm/zod.`,
			);
		}

		if (file.path.startsWith(SCHEMA_SOURCE_PREFIX)) {
			for (const match of source.matchAll(UNSAFE_JSON_TYPE_RE)) {
				failures.push(
					`${file.path}:${lineNumber(source, match.index ?? 0)} types persisted JSON with unknown; use a domain type, JsonValue, or Record<string, JsonValue>.`,
				);
			}
		}
	}

	return failures;
}

// ── SQLite index hints ──────────────────────────────────────────────────────

/*
 * A unary plus in front of a column keeps SQLite's planner off an index, but
 * Postgres rejects it on text columns (the 16 Dec 2026 osCollaborators/open
 * outage). Hints are written only by `sqliteIndexHint` in the dialect module.
 */
const SQLITE_INDEX_HINT_HELPER = "packages/db/src/core-store/dialect.ts";
const UNARY_PLUS_SQL_RE = /\bsql\s*(?:<[^`]*?>)?\s*`\s*\+\s*\$\{/g;

export function analyzeSqliteIndexHints(files: SourceFile[]): string[] {
	const failures: string[] = [];
	for (const file of files) {
		if (file.path === SQLITE_INDEX_HINT_HELPER) continue;
		if (!file.text.includes("+")) continue;
		const source = stripComments(file.text);
		for (const match of source.matchAll(UNARY_PLUS_SQL_RE)) {
			failures.push(
				`${file.path}:${lineNumber(source, match.index ?? 0)} writes a SQLite unary-plus index hint inline; use sqliteIndexHint(db, column) from @tedix/db/core-store/dialect so Postgres queries stay valid.`,
			);
		}
	}
	return failures;
}

// ── Query folders p to z are native Postgres ────────────────────────────────

const NATIVE_QUERY_RE = /^packages\/db\/src\/queries\/[p-z]/;
const DUAL_STORE_EXCEPTIONS = new Set([
	// Desktop's local mode still opens a D1 core for model choice.
	"packages/db/src/queries/runner-policy.ts",
	// Tenant memory is a tenant SQLite store; these use its index hints only.
	"packages/db/src/queries/tenant-memory/facts.ts",
	"packages/db/src/queries/tenant-memory/hybrid-recall.ts",
]);
const DUAL_STORE_IMPORT_RE =
	/from\s+["'](?:\.\.\/)+core-store\/(?:client|dialect)["']/;

export function analyzeNativeQueries(files: SourceFile[]): string[] {
	return files
		.filter(
			(file) =>
				NATIVE_QUERY_RE.test(file.path) &&
				!DUAL_STORE_EXCEPTIONS.has(file.path) &&
				DUAL_STORE_IMPORT_RE.test(stripComments(file.text)),
		)
		.map(
			(file) =>
				`${file.path} imports a dual-store helper; these queries use @tedix/db/schema-pg/core and core-store/pg-sql.`,
		);
}

/**
 * Query files that read or write a store other than the core Postgres, and the
 * store each one names. A path ending in "/" covers its folder.
 */
const SQLITE_QUERY_STORES: Record<string, string> = {
	"agent-session-turn-reads.ts": "D1 log partitions",
	"analytics-audit/partition-sql.ts": "D1 log partitions",
	"artifact-partition-reads.ts": "D1 log partitions",
	"audit-delivery/tables.ts": "D1 log partitions",
	"audit/compaction.ts": "D1 log partitions",
	"billing/active-agent-activity.ts": "D1 log partitions",
	"billing/provider-cost-evidence.ts": "D1 log partitions",
	"catalog/health-history.ts": "D1 log partitions",
	"catalog/history-archive.ts": "D1 log partitions",
	"catalog/snapshot-feed.ts": "D1 log partitions",
	"catalog/sync-logs.ts": "D1 log partitions",
	"commit-alias-counts.ts": "D1 log partitions",
	"d1-retention": "D1 copy, replay and retention",
	"durable-sqlite/": "Durable Object SQLite",
	"event-ledger-archive/": "D1 log partitions",
	"external-agent-identity/attribution.ts": "D1 log partitions",
	"factories/email-delivery.ts": "D1 log partitions",
	"kernel-requests/requests.ts": "D1 log partitions",
	"kernel-runtime-events/partition-reads.ts": "D1 log partitions",
	"kernel-runtime-events/steering-partition-reads.ts": "D1 log partitions",
	"log-partitions.ts": "D1 log partitions",
	"provider-executions.ts": "D1 log partitions",
	"tedi-runtime-event-partitions.ts": "D1 log partitions",
	"tedi-runtime-event-writes.ts": "D1 log partitions",
	"tenant-memory/": "tenant SQLite",
	"usage-ledger.ts": "D1 log partitions",
	"work-items/attempt-step-archive.ts": "D1 log partitions",
	"work-items/attempt-step-partitions.ts": "D1 log partitions",
};
const SQLITE_TABLE_RE = /export const (\w+) = sqliteTable\(/g;
const SCHEMA_VALUE_IMPORT_RE =
	/import\s+\{([^}]*)\}\s+from\s+["'](?:\.\.\/)+schema(?:\/[^"']+)?["']/g;

/**
 * A SQLite table object sent to the core Postgres compiles and mostly works,
 * but maps JSON and booleans for SQLite. Files that still pick a store with
 * the dual-store helpers are checked once they stop importing them.
 */
export function analyzeSqliteTableQueries(files: SourceFile[]): string[] {
	const tables = new Set(
		files
			.filter((file) => file.path.startsWith(SCHEMA_SOURCE_PREFIX))
			.flatMap((file) =>
				[...file.text.matchAll(SQLITE_TABLE_RE)].map((match) => match[1]!),
			),
	);
	const failures: string[] = [];
	for (const file of files) {
		if (!file.path.startsWith(QUERY_SOURCE_PREFIX)) continue;
		if (/\.test\.ts$/.test(file.path)) continue;
		const name = file.path.slice(QUERY_SOURCE_PREFIX.length);
		if (Object.keys(SQLITE_QUERY_STORES).some((path) => name.startsWith(path)))
			continue;
		const source = stripComments(file.text);
		if (DUAL_STORE_IMPORT_RE.test(source)) continue;
		for (const match of source.matchAll(SCHEMA_VALUE_IMPORT_RE)) {
			const used = match[1]!
				.split(",")
				.map((specifier) => specifier.trim().split(/\s+as\s+/)[0]!)
				.filter((specifier) => tables.has(specifier));
			if (used.length > 0)
				failures.push(
					`${file.path}:${lineNumber(source, match.index ?? 0)} imports the SQLite table ${used.join(", ")}; core queries use @tedix/db/schema-pg/core. For another store, name it in SQLITE_QUERY_STORES.`,
				);
		}
	}
	return failures;
}

function trackedFiles(
	pathspecs: readonly string[],
	include = (path: string) => Boolean(path),
): SourceFile[] {
	const result = spawnSync(
		"git",
		[
			"ls-files",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			...pathspecs,
		],
		{ cwd: REPO_ROOT, encoding: "utf8", env: detachedGitEnv() },
	);
	if (result.status !== 0)
		throw new Error(result.stderr || "git ls-files failed");
	return result.stdout
		.split("\n")
		.filter(include)
		.filter((path) => {
			const absolutePath = join(REPO_ROOT, path);
			try {
				return existsSync(absolutePath) && statSync(absolutePath).isFile();
			} catch {
				return false;
			}
		})
		.sort()
		.map((path) => ({
			path,
			text: readFileSync(join(REPO_ROOT, path), "utf8"),
		}));
}

if (import.meta.main) {
	const manifest = JSON.parse(
		readFileSync(MANIFEST_PATH, "utf8"),
	) as DbAccessManifest;
	const sourceFiles = trackedFiles(["apps", "packages"], isProductionSource);
	const accessFailures = analyzeDbAccessPolicy(sourceFiles, manifest);
	const dbFiles = trackedFiles([
		"packages/db/src/queries",
		"packages/db/src/schema",
		"packages/db/scripts",
		".github/workflows",
		"package.json",
		"packages/db/package.json",
	]);
	const architectureFailures = [
		...analyzeDbArchitecture(dbFiles),
		...analyzeSqliteIndexHints(sourceFiles),
		...analyzeNativeQueries(sourceFiles),
		...analyzeSqliteTableQueries(dbFiles),
	];
	if (accessFailures.length > 0) {
		console.error("database access policy check failed:");
		for (const failure of accessFailures) console.error(`- ${failure}`);
	}
	if (architectureFailures.length > 0) {
		console.error("database architecture check failed:");
		for (const failure of architectureFailures) console.error(`- ${failure}`);
	}
	if (accessFailures.length > 0 || architectureFailures.length > 0) {
		process.exit(1);
	}
	console.log(
		`database access and architecture checks passed (${sourceFiles.length} source files, ${dbFiles.length} DB files checked)`,
	);
}
