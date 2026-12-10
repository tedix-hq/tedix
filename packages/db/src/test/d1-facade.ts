import { duplicateOutputColumns } from "./output-columns";

/**
 * The slice of `node:sqlite`'s `DatabaseSync` this facade drives.
 *
 * Declared structurally rather than imported so that this module — which sits
 * under `src/` and is type-checked with the Workers type set — does not pull
 * Node's type definitions into the package's build.
 */
export interface SyncSqliteDatabase {
	prepare(sql: string): {
		all(...params: unknown[]): unknown[];
		get(...params: unknown[]): unknown;
		run(...params: unknown[]): {
			changes: number | bigint;
			lastInsertRowid: number | bigint;
		};
	};
	exec(sql: string): void;
}

/** D1 rejects these outright; `db.batch()` is the transaction primitive. */
const EXPLICIT_TRANSACTION_CONTROL =
	/^\s*(begin|commit|rollback|savepoint|release)\b/i;

/** D1's ceiling on a LIKE/GLOB pattern, in bytes (SQLite's own is 50,000). */
export const D1_MAX_LIKE_PATTERN_BYTES = 50;

/** A LIKE/GLOB operand: a `?` placeholder or a single-quoted literal. */
const LIKE_OPERAND = /\b(?:like|glob)\s+(\?|'(?:[^']|'')*')/gi;

const utf8 = new TextEncoder();

/**
 * Placeholder ordinals (0-based, counting every `?` in the statement) that
 * feed a LIKE/GLOB pattern, plus any literal pattern already over the cap.
 */
function likePatterns(query: string): {
	boundOrdinals: number[];
	oversizedLiterals: string[];
} {
	const boundOrdinals: number[] = [];
	const oversizedLiterals: string[] = [];
	for (const match of query.matchAll(LIKE_OPERAND)) {
		const operand = match[1] ?? "";
		const operandStart = match.index + match[0].length - operand.length;
		if (operand === "?") {
			let ordinal = 0;
			for (let i = 0; i < operandStart; i += 1)
				if (query[i] === "?") ordinal += 1;
			boundOrdinals.push(ordinal);
			continue;
		}
		const literal = operand.slice(1, -1).replaceAll("''", "'");
		if (utf8.encode(literal).length > D1_MAX_LIKE_PATTERN_BYTES)
			oversizedLiterals.push(literal);
	}
	return { boundOrdinals, oversizedLiterals };
}

function oversizedLikePatternError(pattern: string, query: string): Error {
	return new Error(
		`D1_ERROR: LIKE or GLOB pattern too complex: ${utf8.encode(pattern).length} bytes exceeds ` +
			`D1's ${D1_MAX_LIKE_PATTERN_BYTES}-byte cap. Match a substring of any length with ` +
			`instr(column, ?) > 0 instead.\nSQL: ${query}`,
	);
}

export interface D1FacadeOptions {
	/**
	 * Fail any statement bound with more than this many parameters, mirroring
	 * D1's per-statement ceiling. Defaults to 100. Pass `null` to disable when a
	 * test deliberately exercises a large statement.
	 */
	maxBoundParams?: number | null;

	/** Lets a test write a competing row immediately before statement preparation. */
	onPrepare?: (query: string, db: SyncSqliteDatabase) => void;
}

/**
 * Wrap a `node:sqlite` database as a `D1Database` that fails the way D1 fails.
 */
export function createD1Facade(
	db: SyncSqliteDatabase,
	options: D1FacadeOptions = {},
): D1Database {
	const maxBoundParams =
		options.maxBoundParams === undefined ? 100 : options.maxBoundParams;
	let batchQueue: Promise<void> = Promise.resolve();
	// Cache SQL-text validation, never SQLite statements or their bound values.
	const validatedProjections = new Set<string>();

	const wrap = (query: string) => {
		if (EXPLICIT_TRANSACTION_CONTROL.test(query)) {
			throw new Error(
				`D1_ERROR: explicit transaction statements are not allowed: ${query.trim()}. ` +
					"Use db.batch() — D1 wraps a batch in an implicit transaction. [code: 7500]",
			);
		}
		if (!validatedProjections.has(query)) {
			const duplicates = duplicateOutputColumns(query);
			if (duplicates.length > 0) {
				throw new Error(
					`D1 hazard: query emits duplicate output column name(s): ${duplicates.join(", ")}.\n` +
						"D1 returns one object per row, so these collapse and every later column " +
						"decodes into the wrong field. Use prefixedColumns() from ../utils/select, " +
						"or the relational query builder, which aliases every column to its unique key.\n" +
						`SQL: ${query}`,
				);
			}
			if (validatedProjections.size >= 128) {
				const oldest = validatedProjections.values().next().value;
				if (oldest !== undefined) validatedProjections.delete(oldest);
			}
			validatedProjections.add(query);
		}
		const patterns = likePatterns(query);
		const oversizedLiteral = patterns.oversizedLiterals[0];
		if (oversizedLiteral !== undefined)
			throw oversizedLikePatternError(oversizedLiteral, query);
		options.onPrepare?.(query, db);
		const statement = db.prepare(query);
		let bound: unknown[] = [];
		const prepared = {
			bind: (...values: unknown[]) => {
				if (maxBoundParams !== null && values.length > maxBoundParams) {
					throw new Error(
						`D1_ERROR: too many SQL variables (${values.length} > ${maxBoundParams}). ` +
							"Chunk the values — see chunkForBoundParams in ../utils/batch.",
					);
				}
				for (const ordinal of patterns.boundOrdinals) {
					const pattern = values[ordinal];
					if (
						typeof pattern === "string" &&
						utf8.encode(pattern).length > D1_MAX_LIKE_PATTERN_BYTES
					)
						throw oversizedLikePatternError(pattern, query);
				}
				bound = values;
				return prepared;
			},
			all: async () => ({
				results: statement.all(...bound),
				success: true,
				meta: {},
			}),
			run: async () => {
				const result = statement.run(...bound);
				return {
					success: true,
					meta: {
						changes: Number(result.changes),
						last_row_id: Number(result.lastInsertRowid),
						duration: 0,
					},
				};
			},
			first: async (column?: string) => {
				const row = statement.get(...bound) as
					| Record<string, unknown>
					| undefined;
				return column ? (row?.[column] ?? null) : (row ?? null);
			},
			raw: async () =>
				(statement.all(...bound) as Array<Record<string, unknown>>).map(
					Object.values,
				),
		};
		return prepared;
	};

	// Issue transaction control directly to SQLite to model D1's implicit batch transaction.
	const facadeBatch = (statements: Array<{ all: () => Promise<unknown> }>) => {
		const run = batchQueue.then(async () => {
			db.exec("BEGIN");
			try {
				const results = [];
				for (const statement of statements) {
					results.push(await statement.all());
				}
				db.exec("COMMIT");
				return results;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		});
		batchQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	return {
		prepare: wrap,
		batch: facadeBatch,
		exec: async (query: string) => {
			db.exec(query);
			return { count: 0, duration: 0 };
		},
		dump: async () => new ArrayBuffer(0),
		// A single SQLite instance exercises session bookmarks without simulating replica lag.
		withSession: (constraintOrBookmark?: string) => {
			let queries = 0;
			const session = {
				prepare: (query: string) => {
					queries += 1;
					return wrap(query);
				},
				batch: async (statements: Array<{ all: () => Promise<unknown> }>) => {
					queries += 1;
					return facadeBatch(statements);
				},
				getBookmark: () =>
					queries === 0
						? null
						: `${constraintOrBookmark ?? "first-unconstrained"}-${queries}`,
			};
			return session;
		},
	} as unknown as D1Database;
}
