import { AsyncLocalStorage } from "node:async_hooks";

type ReadResult = { rows: unknown[] };

const sharedReads = new AsyncLocalStorage<Map<string, Promise<ReadResult>>>();

/**
 * Within `fn`, two identical SELECTs with the same values are sent once and
 * share the answer. For one request that calls several complete reads, each
 * with its own access checks: every check still runs, on the row the first one
 * fetched. Any other statement forgets the answers, so a read after a write
 * sees it.
 */
export function withSharedReads<T>(fn: () => Promise<T>): Promise<T> {
	return sharedReads.getStore() ? fn() : sharedReads.run(new Map(), fn);
}

function isPlainRead(text: string) {
	return /^\s*select\b/i.test(text) && !/\bfor\s+(update|share)\b/i.test(text);
}

/** `key` names who decodes the rows, so differently decoded rows never mix. */
export function shareRead<Result extends ReadResult | ReadResult[]>(
	key: string,
	statements: readonly { sql: string; params?: unknown }[],
	send: () => Promise<Result>,
): Promise<Result> {
	const reads = sharedReads.getStore();
	if (!reads) return send();
	if (!statements.every(({ sql }) => isPlainRead(sql))) {
		reads.clear();
		return send().finally(() => reads.clear());
	}
	const id = JSON.stringify([key, statements.map((s) => [s.sql, s.params])]);
	const known = reads as unknown as Map<string, Promise<Result>>;
	let answer = known.get(id);
	if (!answer) {
		answer = send();
		known.set(id, answer);
		// A failed read is sent again.
		answer.catch(() => known.delete(id));
	}
	return answer.then(copyRows);
}

/** Callers may change the rows they get, never each other's. */
function copyRows<Result extends ReadResult | ReadResult[]>(
	result: Result,
): Result {
	const copy = (one: ReadResult) => ({
		...one,
		rows: one.rows.map((row) => (Array.isArray(row) ? [...row] : row)),
	});
	return (Array.isArray(result) ? result.map(copy) : copy(result)) as Result;
}
