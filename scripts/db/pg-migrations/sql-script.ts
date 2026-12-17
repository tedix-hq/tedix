/**
 * Plans how one drizzle-pg migration file runs. A lexer splits the file into
 * top-level statements (single-quoted, E'' and dollar-quoted strings, quoted
 * identifiers and comments never split a statement), grouped by drizzle's
 * `--> statement-breakpoint` comments, and the plan picks one of three modes:
 *
 * - transactional: no transaction control and nothing that must run outside a
 *   transaction. The runner applies the whole file and its ledger row in one
 *   transaction.
 * - transaction-owning: the file is exactly one BEGIN … COMMIT block. The
 *   runner adopts that block as its own transaction, so the ledger row commits
 *   with it.
 * - stepwise: the file holds CREATE/DROP INDEX CONCURRENTLY, which PostgreSQL
 *   refuses inside a transaction. Each such statement must be alone in its
 *   chunk; every other chunk commits atomically with a step row. A reviewed
 *   file that must commit chunk by chunk (NOT VALID, then VALIDATE) is planned
 *   stepwise through `commitPerChunk`.
 *
 * Any other shape (VACUUM, several transactions in one file, CONCURRENTLY
 * mixed into a chunk or a BEGIN block) is refused before any lock or DDL.
 */
import { RolloutError } from "./errors.ts";

export interface ScriptStatement {
	/** Original text, without the terminating semicolon. */
	text: string;
	/**
	 * The statement with comments and string contents removed, unquoted words
	 * lowercased and quoted identifiers kept as written.
	 */
	code: string;
}

/** End of the comment starting at `i` (nested block comments included), or -1. */
function commentEnd(sql: string, i: number): number {
	if (sql[i] === "-" && sql[i + 1] === "-") {
		const end = sql.indexOf("\n", i);
		return end === -1 ? sql.length : end;
	}
	if (sql[i] !== "/" || sql[i + 1] !== "*") return -1;
	let depth = 1;
	let j = i + 2;
	while (j < sql.length && depth > 0) {
		if (sql[j] === "/" && sql[j + 1] === "*") {
			depth += 1;
			j += 2;
		} else if (sql[j] === "*" && sql[j + 1] === "/") {
			depth -= 1;
			j += 2;
		} else j += 1;
	}
	if (depth > 0)
		throw new RolloutError("Unterminated block comment in migration", 400);
	return j;
}

/** Statements in breakpoint order; empty chunks are dropped. */
export function splitScript(sql: string): ScriptStatement[][] {
	const chunks: ScriptStatement[][] = [];
	let chunk: ScriptStatement[] = [];
	// Index of the statement's first character outside comments, or -1.
	let start = -1;
	let code = "";
	const flushStatement = (end: number) => {
		const normalized = code.trim();
		if (normalized.length > 0 && start !== -1)
			chunk.push({ text: sql.slice(start, end).trim(), code: normalized });
		code = "";
		start = -1;
	};
	const flushChunk = () => {
		if (chunk.length > 0) chunks.push(chunk);
		chunk = [];
	};
	const isIdent = (ch: string | undefined) =>
		ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
	const begin = (at: number) => {
		if (start === -1) start = at;
	};
	// Whitespace outside quoted identifiers collapses to one space.
	const space = () => {
		if (!code.endsWith(" ")) code += " ";
	};

	let i = 0;
	while (i < sql.length) {
		const ch = sql[i]!;
		const comment = commentEnd(sql, i);
		if (comment !== -1) {
			if (/^-->\s*statement-breakpoint/.test(sql.slice(i, comment))) {
				flushStatement(i);
				flushChunk();
			}
			space();
			i = comment;
			continue;
		}
		if (ch === "'") {
			begin(i);
			const escapes =
				(sql[i - 1] === "E" || sql[i - 1] === "e") && !isIdent(sql[i - 2]);
			let j = i + 1;
			for (;;) {
				if (j >= sql.length)
					throw new RolloutError("Unterminated string in migration", 400);
				if (escapes && sql[j] === "\\") {
					j += 2;
					continue;
				}
				if (sql[j] === "'") {
					if (sql[j + 1] === "'") {
						j += 2;
						continue;
					}
					break;
				}
				j += 1;
			}
			code += "''";
			i = j + 1;
			continue;
		}
		if (ch === '"') {
			begin(i);
			let j = i + 1;
			for (;;) {
				if (j >= sql.length)
					throw new RolloutError(
						"Unterminated quoted identifier in migration",
						400,
					);
				if (sql[j] === '"') {
					if (sql[j + 1] === '"') {
						j += 2;
						continue;
					}
					break;
				}
				j += 1;
			}
			code += sql.slice(i, j + 1);
			i = j + 1;
			continue;
		}
		if (ch === "$" && !isIdent(sql[i - 1])) {
			const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
			if (tag) {
				begin(i);
				const close = sql.indexOf(tag[0], i + tag[0].length);
				if (close === -1)
					throw new RolloutError(
						`Unterminated dollar-quoted string ${tag[0]} in migration`,
						400,
					);
				space();
				code += "$$ ";
				i = close + tag[0].length;
				continue;
			}
		}
		if (ch === ";") {
			flushStatement(i);
			i += 1;
			continue;
		}
		if (/\s/.test(ch)) space();
		else {
			begin(i);
			code += ch.toLowerCase();
		}
		i += 1;
	}
	flushStatement(sql.length);
	flushChunk();
	return chunks;
}

const TRANSACTION_CONTROL =
	/^(begin|start transaction|commit|end|rollback|abort|savepoint|release|prepare transaction)\b/;
const OPENS_TRANSACTION = /^(begin|start transaction)( transaction| work)?$/;
const CLOSES_TRANSACTION = /^(commit|end)( transaction| work)?$/;
const CONCURRENT_INDEX =
	/^(create (unique )?index concurrently|drop index concurrently)\b/;
/** Statements PostgreSQL runs only outside a transaction, with no recovery rule here. */
const OUTSIDE_TRANSACTION =
	/^(vacuum|create database|drop database|alter database .* set tablespace|alter system|create tablespace|drop tablespace|reindex\b.*\bconcurrently\b|alter table .* detach partition .* concurrently\b)/;

export type StepwiseStep =
	| { kind: "transactional"; statements: string[] }
	| {
			kind: "create-index-concurrently";
			statement: string;
			/** Index name; PostgreSQL creates it in the table's schema. */
			name: string;
			/** The table as the statement names it, for to_regclass(). */
			table: string;
			ifNotExists: boolean;
			unique: boolean;
			/** The statement after its table name: method, keys, INCLUDE, WITH, WHERE. */
			tail: string;
	  }
	| {
			kind: "drop-index-concurrently";
			statement: string;
			/** The index as the statement names it, for to_regclass(). */
			target: string;
	  };

export type MigrationPlan =
	| { mode: "transactional"; chunks: string[][] }
	| { mode: "transaction-owning"; chunks: string[][] }
	| { mode: "stepwise"; steps: StepwiseStep[] };

/** Joins statements so a trailing line comment can never swallow a separator. */
export function chunkText(statements: string[]): string {
	return statements.map((statement) => `${statement}\n;`).join("\n");
}

const NAME = `(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`;
const QUALIFIED = `${NAME}(?: ?\\. ?${NAME})?`;
const CREATE_CONCURRENTLY = new RegExp(
	`^create (?:unique )?index concurrently (if not exists )?(${NAME}) on (?:only )?(${QUALIFIED})[ (]`,
);
const DROP_CONCURRENTLY = new RegExp(
	`^drop index concurrently (?:if exists )?(${QUALIFIED})(?: (?:cascade|restrict))?$`,
);

/** The identifier's value: quotes removed, or as PostgreSQL folded it. */
export function unquoteIdentifier(name: string): string {
	return name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name;
}

const QUALIFIED_PARTS = new RegExp(`^(${NAME})(?: ?\\. ?(${NAME}))?$`);

/** A matched qualified name without the spaces the lexer kept around its dot. */
function qualifiedName(name: string): string {
	const [, first, second] = QUALIFIED_PARTS.exec(name)!;
	return second === undefined ? first! : `${first}.${second}`;
}

const HEAD_TOKEN = /^(?:[A-Za-z_][A-Za-z0-9_$]*|"(?:[^"]|"")+")/;

/** Index past the whitespace and comments starting at `i`. */
function skipGap(sql: string, i: number): number {
	for (;;) {
		while (i < sql.length && /\s/.test(sql[i]!)) i += 1;
		const end = commentEnd(sql, i);
		if (end === -1) return i;
		i = end;
	}
}

/**
 * Reads the original text of a CREATE INDEX CONCURRENTLY statement up to its
 * table name, skipping comments as the lexer does, and returns what follows.
 */
function createIndexTail(
	text: string,
): { unique: boolean; tail: string } | undefined {
	let at = 0;
	const take = () => {
		const start = skipGap(text, at);
		const token = HEAD_TOKEN.exec(text.slice(start));
		if (!token) return undefined;
		at = start + token[0].length;
		return token[0];
	};
	const keyword = (word: string) => {
		const saved = at;
		if (take()?.toLowerCase() === word) return true;
		at = saved;
		return false;
	};
	if (!keyword("create")) return undefined;
	const unique = keyword("unique");
	if (!keyword("index") || !keyword("concurrently")) return undefined;
	if (keyword("if") && !(keyword("not") && keyword("exists"))) return undefined;
	if (take() === undefined || !keyword("on")) return undefined;
	keyword("only");
	if (take() === undefined) return undefined;
	const dot = skipGap(text, at);
	if (text[dot] === ".") {
		at = dot + 1;
		if (take() === undefined) return undefined;
	}
	return { unique, tail: ` ${text.slice(at)}` };
}

function concurrentStep(
	migration: string,
	statement: ScriptStatement,
): StepwiseStep {
	const create = CREATE_CONCURRENTLY.exec(statement.code);
	const head = create ? createIndexTail(statement.text) : undefined;
	if (create && head)
		return {
			kind: "create-index-concurrently",
			statement: statement.text,
			name: unquoteIdentifier(create[2]!),
			table: qualifiedName(create[3]!),
			ifNotExists: create[1] !== undefined,
			...head,
		};
	const drop = DROP_CONCURRENTLY.exec(statement.code);
	if (drop)
		return {
			kind: "drop-index-concurrently",
			statement: statement.text,
			target: qualifiedName(drop[1]!),
		};
	throw new RolloutError(
		`Migration ${migration} has a CONCURRENTLY statement the runner cannot read: ` +
			statement.text.slice(0, 160),
		400,
	);
}

export function planMigration(
	name: string,
	sql: string,
	options: { commitPerChunk?: boolean } = {},
): MigrationPlan {
	const chunks = splitScript(sql);
	const statements = chunks.flat();
	if (statements.length === 0)
		throw new RolloutError(`Migration ${name} contains no statements`, 400);
	const outside = statements.find(({ code }) => OUTSIDE_TRANSACTION.test(code));
	if (outside)
		throw new RolloutError(
			`Migration ${name} runs a statement that must stay outside a transaction ` +
				`and has no recovery rule in the runner: ${outside.text.slice(0, 160)}`,
			400,
		);
	const control = statements.filter(({ code }) =>
		TRANSACTION_CONTROL.test(code),
	);
	const concurrent = statements.filter(({ code }) =>
		CONCURRENT_INDEX.test(code),
	);

	if (control.length > 0) {
		const first = statements[0]!;
		const last = statements.at(-1)!;
		if (
			concurrent.length > 0 ||
			control.length !== 2 ||
			!OPENS_TRANSACTION.test(first.code) ||
			!CLOSES_TRANSACTION.test(last.code)
		)
			throw new RolloutError(
				`Migration ${name} controls transactions but is not one BEGIN … COMMIT ` +
					`block without CONCURRENTLY statements; the runner cannot apply it atomically`,
				400,
			);
		const inner = chunks
			.map((chunk) =>
				chunk
					.filter((statement) => statement !== first && statement !== last)
					.map(({ text }) => text),
			)
			.filter((chunk) => chunk.length > 0);
		if (inner.length === 0)
			throw new RolloutError(`Migration ${name} contains no statements`, 400);
		return { mode: "transaction-owning", chunks: inner };
	}

	if (concurrent.length === 0 && !options.commitPerChunk)
		return {
			mode: "transactional",
			chunks: chunks.map((chunk) => chunk.map(({ text }) => text)),
		};

	const steps: StepwiseStep[] = chunks.map((chunk) => {
		const concurrentStatement = chunk.find(({ code }) =>
			CONCURRENT_INDEX.test(code),
		);
		if (!concurrentStatement)
			return { kind: "transactional", statements: chunk.map((s) => s.text) };
		if (chunk.length !== 1)
			throw new RolloutError(
				`Migration ${name} mixes a CONCURRENTLY statement with other statements ` +
					`in one chunk; give it its own statement-breakpoint`,
				400,
			);
		return concurrentStep(name, concurrentStatement);
	});
	return { mode: "stepwise", steps };
}
