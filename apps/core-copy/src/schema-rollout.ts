/**
 * Guarded additive rollout for predeclared drizzle-pg migrations. POST /schema
 * with {"only": [...]} applies only the named migrations from the certified
 * CORE_COPY_MIGRATIONS manifest: the names are stable operation IDs and the
 * SQL always comes from the embedded manifest, never from the request.
 *
 * Guards, per the DB reviewer:
 * - Every statement must be an additive CREATE INDEX or CREATE EXTENSION;
 *   any other statement refuses the whole call before DDL runs.
 * - Calls serialize on a session advisory lock instead of interleaving.
 * - Each statement runs with a bounded lock_timeout and retries transient
 *   lock waits; CONCURRENTLY runs as its own bare chunk, never in BEGIN.
 * - A healthy same-name index is preserved and ledgers truthfully; an
 *   invalid, not-ready or differently-defined index fails closed and is
 *   never dropped, and an in-progress build blocks the call.
 * - The ledger records only migrations actually applied, so skipped older
 *   migrations are never written.
 */
import { createHash } from "node:crypto";
import type { PgQuery } from "../../../scripts/db/core-copy.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import { isRetryableLockError } from "./capture.ts";

type Row = Record<string, unknown>;

export class RolloutError extends Error {
	constructor(
		message: string,
		readonly status: number = 500,
	) {
		super(message);
	}
}

export interface IndexKey {
	text: string;
	isExpression: boolean;
}
export interface ParsedIndex {
	unique: boolean;
	concurrently: boolean;
	name: string;
	schema: string;
	table: string;
	method: string;
	keys: IndexKey[];
	where: string | null;
}
export type ClassifiedStatement =
	| { kind: "index"; index: ParsedIndex }
	| { kind: "extension"; name: string }
	| { kind: "other" };

const IDENT = `[a-z_][a-z0-9_]*`;
const UNQUOTED = new RegExp(`^${IDENT}$`, "i");
const unquote = (name: string) =>
	name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name;

export function splitStatements(sql: string): string[] {
	return sql
		.split(/-->\s*statement-breakpoint/)
		.map((part) =>
			part
				.split("\n")
				.filter((line) => !line.trimStart().startsWith("--"))
				.join("\n")
				.trim(),
		)
		.filter((part) => part.length > 0);
}

function splitTopLevel(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "(") depth += 1;
		else if (ch === ")") depth -= 1;
		else if (ch === "," && depth === 0) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts.map((part) => part.trim()).filter(Boolean);
}

function parseIndexKey(text: string): IndexKey {
	let rest = text.trim();
	let nulls: "first" | "last" | undefined;
	const nullsMatch = /\s+nulls\s+(first|last)\s*$/i.exec(rest);
	if (nullsMatch) {
		nulls = nullsMatch[1]!.toLowerCase() as "first" | "last";
		rest = rest.slice(0, nullsMatch.index).trim();
	}
	let direction: "asc" | "desc" | undefined;
	const dirMatch = /\s+(asc|desc)\s*$/i.exec(rest);
	if (dirMatch) {
		direction = dirMatch[1]!.toLowerCase() as "asc" | "desc";
		rest = rest.slice(0, dirMatch.index).trim();
	}
	const keyMatch = new RegExp(
		`^("[^"]+"|${IDENT})(?:\\s+("[^"]+"|${IDENT}(?:\\.${IDENT})?))?$`,
		"i",
	).exec(rest);
	if (!keyMatch) return { text: rest, isExpression: true };
	const column = unquote(keyMatch[1]!);
	const opclass = keyMatch[2] ? unquote(keyMatch[2]) : undefined;
	// pg_get_indexdef omits the default ASC direction and the default null
	// ordering (LAST for ASC, FIRST for DESC).
	let canonical = column;
	if (opclass) canonical += ` ${opclass}`;
	if (direction === "desc") canonical += " DESC";
	if (nulls === "first" && direction !== "desc") canonical += " NULLS FIRST";
	if (nulls === "last" && direction === "desc") canonical += " NULLS LAST";
	return { text: canonical, isExpression: false };
}

export function parseCreateIndex(statement: string): ParsedIndex {
	const head = new RegExp(
		`^create\\s+(unique\\s+)?index\\s+(concurrently\\s+)?` +
			`(if\\s+not\\s+exists\\s+)?` +
			`(?:"(${IDENT})"|(${IDENT}))\\s+on\\s+` +
			`(?:"(${IDENT})"|(${IDENT}))?(?:\\s*\\.\\s*)?(?:"(${IDENT})"|(${IDENT}))` +
			`(?:\\s+using\\s+(${IDENT}))?`,
		"i",
	).exec(statement.trim());
	if (!head) throw new RolloutError(`Cannot parse CREATE INDEX: ${statement}`);
	const name = head[4] ?? head[5];
	const first = head[6] ?? head[7];
	const second = head[8] ?? head[9];
	// The required identifier is always the table; a leading identifier it
	// backtracks away from is the schema qualifier.
	const schema = first ?? "public";
	const table = second;
	if (!name || !table)
		throw new RolloutError(`Cannot parse CREATE INDEX: ${statement}`);
	const method = (head[10] ?? "btree").toLowerCase();
	const open = statement.indexOf("(", head[0].length);
	if (open === -1)
		throw new RolloutError(`CREATE INDEX has no column list: ${statement}`);
	let depth = 0;
	let close = -1;
	for (let i = open; i < statement.length; i += 1) {
		if (statement[i] === "(") depth += 1;
		else if (statement[i] === ")") {
			depth -= 1;
			if (depth === 0) {
				close = i;
				break;
			}
		}
	}
	if (close === -1)
		throw new RolloutError(
			`CREATE INDEX column list is unbalanced: ${statement}`,
		);
	const keys = splitTopLevel(statement.slice(open + 1, close)).map(
		parseIndexKey,
	);
	if (keys.length === 0)
		throw new RolloutError(`CREATE INDEX has no keys: ${statement}`);
	const tail = statement
		.slice(close + 1)
		.trim()
		.replace(/;+\s*$/, "");
	let where: string | null = null;
	if (tail) {
		const whereMatch = /^where\s+(.+)$/is.exec(tail);
		if (!whereMatch)
			throw new RolloutError(
				`CREATE INDEX has an unhandled trailing clause: ${tail}`,
			);
		where = whereMatch[1]!.trim();
		// pg_get_indexdef wraps the predicate in parentheses; strip one outer
		// balanced pair so both sides compare in that canonical form.
		if (where.startsWith("(") && where.endsWith(")")) {
			let level = 0;
			let balanced = true;
			for (let i = 0; i < where.length; i += 1) {
				if (where[i] === "(") level += 1;
				else if (where[i] === ")") level -= 1;
				if (level === 0 && i < where.length - 1) balanced = false;
			}
			if (balanced) where = where.slice(1, -1).trim();
		}
	}
	return {
		unique: Boolean(head[1]),
		concurrently: Boolean(head[2]),
		name,
		schema,
		table,
		method,
		keys,
		where,
	};
}

export function classifyStatement(statement: string): ClassifiedStatement {
	const trimmed = statement.trim();
	if (/^create\s+(unique\s+)?index\s/i.test(trimmed))
		return { kind: "index", index: parseCreateIndex(trimmed) };
	const extension =
		/^create\s+extension\s+(if\s+not\s+exists\s+)?(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))\s*;?\s*$/i.exec(
			trimmed,
		);
	if (extension) {
		const name = extension[2] ?? extension[3];
		if (name) return { kind: "extension", name };
	}
	return { kind: "other" };
}

function normalizeDef(def: string): string {
	return def
		.replace(/"/g, "")
		.replace(/\s*,\s*/g, ", ")
		.replace(/\s+/g, " ")
		.trim();
}

/** The canonical indexdef pg_get_indexdef reports for the parsed statement. */
export function expectedIndexDef(index: ParsedIndex): string {
	const keys = index.keys
		.map((key) =>
			key.isExpression
				? key.text.startsWith("(")
					? key.text
					: `(${key.text})`
				: key.text,
		)
		.join(", ");
	return normalizeDef(
		`CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${index.name} ` +
			`ON ${index.schema}.${index.table} USING ${index.method} (${keys})` +
			(index.where ? ` WHERE (${index.where})` : ""),
	);
}

export interface IndexState {
	schema: string;
	name: string;
	ready: boolean;
	valid: boolean;
	def: string;
}

async function indexState(
	query: PgQuery,
	name: string,
	schema: string,
): Promise<IndexState | undefined> {
	const result = await query(
		`SELECT n.nspname AS schema, c.relname AS name,
			i.indisready AS ready, i.indisvalid AS valid,
			pg_get_indexdef(i.indexrelid) AS def
		FROM pg_index i
		JOIN pg_class c ON c.oid = i.indexrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE c.relname = $1`,
		[name],
	);
	const row = result.rows.find((r) => String(r.schema) === schema);
	if (!row) return undefined;
	return {
		schema: String(row.schema),
		name: String(row.name),
		ready: row.ready === true,
		valid: row.valid === true,
		def: String(row.def),
	};
}

async function assertNoActiveBuild(
	query: PgQuery,
	index: ParsedIndex,
): Promise<void> {
	const result = await query(
		`SELECT c.relname AS index_name, p.phase
		FROM pg_stat_progress_create_index p
		JOIN pg_class c ON c.oid = p.index_relid
		WHERE c.relname = $1`,
		[index.name],
	);
	const build = result.rows[0];
	if (build)
		throw new RolloutError(
			`A CREATE INDEX build for ${index.name} is already in progress ` +
				`(phase ${String(build.phase)}); inspect its progress instead of retrying`,
			409,
		);
}

function assertIndexMatches(index: ParsedIndex, state: IndexState): void {
	if (!state.ready || !state.valid)
		throw new RolloutError(
			`Index ${state.name} exists but is not usable ` +
				`(indisready=${state.ready}, indisvalid=${state.valid}); ` +
				`it is left in place for the owner to inspect or rebuild`,
			409,
		);
	const expected = expectedIndexDef(index);
	const actual = normalizeDef(state.def);
	if (actual !== expected)
		throw new RolloutError(
			`Index ${state.name} exists with a different definition ` +
				`(actual: ${state.def}; expected: ${expected}); ` +
				`it is left in place for the owner to resolve`,
			409,
		);
}

export interface RolloutOptions {
	/** Per-statement lock_timeout in milliseconds (default 10_000). */
	lockTimeoutMs?: number;
	/** Attempts per statement before failing (default 3). */
	maxAttempts?: number;
	/** Delay between attempts in milliseconds (default 250). */
	retryDelayMs?: number;
	/** Test hook: replaces the real timer. */
	wait?: (ms: number) => Promise<unknown>;
	/** Test seam: the certified migration manifest. */
	migrations?: { name: string; sql: string }[];
}

export interface StatementReceipt {
	kind: "index" | "extension";
	name: string;
	outcome: "created" | "preserved";
	retries: number;
	def?: string;
	ready?: boolean;
	valid?: boolean;
}
export interface MigrationReceipt {
	migration: string;
	sha256: string;
	statements: StatementReceipt[];
}
export interface RolloutResult {
	scoped: true;
	applied: string[];
	alreadyApplied: number;
	total: number;
	migrations: MigrationReceipt[];
}

const defaultWait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runWithRetry(
	run: () => Promise<unknown>,
	attempts: number,
	delayMs: number,
	wait: (ms: number) => Promise<unknown>,
): Promise<number> {
	let retries = 0;
	for (;;) {
		try {
			await run();
			return retries;
		} catch (error) {
			if (!isRetryableLockError(error) || retries + 1 >= attempts) throw error;
			retries += 1;
			if (delayMs > 0) await wait(delayMs);
		}
	}
}

export async function applySchemaScoped(
	query: PgQuery,
	only: string[],
	options: RolloutOptions = {},
): Promise<RolloutResult> {
	if (!Array.isArray(only) || only.length === 0)
		throw new RolloutError('"only" must name at least one migration', 400);
	const manifest = options.migrations ?? CORE_COPY_MIGRATIONS;
	const requested = new Set(only);
	const unknown = [...requested].filter(
		(name) => !manifest.some((m) => m.name === name),
	);
	if (unknown.length > 0)
		throw new RolloutError(
			`"only" names no certified migration: ${unknown.join(", ")}`,
			400,
		);

	// Preflight every requested migration before any DDL runs: each statement
	// must classify as an additive CREATE INDEX or CREATE EXTENSION.
	const planned = manifest
		.filter((m) => requested.has(m.name))
		.map((migration) => ({
			migration,
			statements: splitStatements(migration.sql).map((statement) => ({
				statement,
				classified: classifyStatement(statement),
			})),
		}));
	for (const { migration, statements } of planned) {
		if (statements.length === 0)
			throw new RolloutError(
				`Migration ${migration.name} contains no statements`,
				400,
			);
		for (const { statement, classified } of statements) {
			if (classified.kind === "other")
				throw new RolloutError(
					`Migration ${migration.name} is not additive; the scoped ` +
						`rollout refuses this statement: ${statement.slice(0, 160)}`,
					400,
				);
		}
	}

	const lockTimeoutMs = Math.max(
		1,
		Math.trunc(options.lockTimeoutMs ?? 10_000),
	);
	const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 3));
	const retryDelayMs = Math.max(0, Math.trunc(options.retryDelayMs ?? 250));
	const wait = options.wait ?? defaultWait;

	await query(
		`CREATE TABLE IF NOT EXISTS core_copy_migrations (
			name text PRIMARY KEY,
			applied_at timestamptz NOT NULL DEFAULT now()
		)`,
		[],
	);
	const lock = await query(
		`SELECT pg_try_advisory_lock(hashtext('core_copy_schema_rollout')) AS locked`,
		[],
	);
	if (lock.rows[0]?.locked !== true)
		throw new RolloutError(
			"Another schema rollout holds the advisory lock; retry after it finishes",
			409,
		);
	try {
		await query(`SET lock_timeout = '${lockTimeoutMs}'`, []);
		const applied = await query(`SELECT name FROM core_copy_migrations`, []);
		const done = new Set(applied.rows.map((row) => String(row.name)));
		const result: RolloutResult = {
			scoped: true,
			applied: [],
			alreadyApplied: 0,
			total: manifest.length,
			migrations: [],
		};
		for (const { migration, statements } of planned) {
			if (done.has(migration.name)) {
				result.alreadyApplied += 1;
				continue;
			}
			const receipt: MigrationReceipt = {
				migration: migration.name,
				sha256: createHash("sha256").update(migration.sql).digest("hex"),
				statements: [],
			};
			for (const { statement, classified } of statements) {
				if (classified.kind === "extension") {
					const retries = await runWithRetry(
						() => query(statement, []),
						maxAttempts,
						retryDelayMs,
						wait,
					);
					const check = await query(
						`SELECT extname FROM pg_extension WHERE extname = $1`,
						[classified.name],
					);
					if (check.rows.length === 0)
						throw new RolloutError(
							`Extension ${classified.name} is absent after its ` +
								`statement in ${migration.name}`,
							500,
						);
					receipt.statements.push({
						kind: "extension",
						name: classified.name,
						outcome: "created",
						retries,
					});
					continue;
				}
				if (classified.kind !== "index")
					throw new RolloutError(
						`Migration ${migration.name} is not additive; the ` +
							`scoped rollout refuses this statement: ` +
							statement.slice(0, 160),
						400,
					);
				const index = classified.index;
				await assertNoActiveBuild(query, index);
				const existing = await indexState(query, index.name, index.schema);
				if (existing) {
					assertIndexMatches(index, existing);
					receipt.statements.push({
						kind: "index",
						name: index.name,
						outcome: "preserved",
						retries: 0,
						def: existing.def,
						ready: existing.ready,
						valid: existing.valid,
					});
					continue;
				}
				let retries = 0;
				try {
					retries = await runWithRetry(
						() => query(statement, []),
						maxAttempts,
						retryDelayMs,
						wait,
					);
				} catch (error) {
					const message =
						error instanceof Error ? error.message : String(error);
					throw new RolloutError(
						`Migration ${migration.name} failed: ${message}\n` +
							statement.slice(0, 200),
					);
				}
				const created = await indexState(query, index.name, index.schema);
				if (!created)
					throw new RolloutError(
						`Index ${index.name} is absent after its statement in ` +
							`${migration.name}`,
						500,
					);
				assertIndexMatches(index, created);
				receipt.statements.push({
					kind: "index",
					name: index.name,
					outcome: "created",
					retries,
					def: created.def,
					ready: created.ready,
					valid: created.valid,
				});
			}
			await query(
				`INSERT INTO core_copy_migrations (name) VALUES ($1)
				ON CONFLICT (name) DO NOTHING`,
				[migration.name],
			);
			result.applied.push(migration.name);
			result.migrations.push(receipt);
		}
		return result;
	} finally {
		await query(
			`SELECT pg_advisory_unlock(hashtext('core_copy_schema_rollout'))`,
			[],
		).catch(() => undefined);
	}
}
