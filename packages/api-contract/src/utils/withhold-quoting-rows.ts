/**
 * Takes quoted billing answers out of rows that the count found, inside one
 * object's own store. The store says where the originals go.
 */
import type { JsonValue } from "../schemas/common";
import { type CountedSql, KEY_VALUE, quoted } from "./billing-read-counts";
import { withoutQuotedAnswers } from "./quoted-billing-answers";
import { WITHHELD_ANSWER } from "./withheld-billing";

interface CleanedStorage {
	sql: Pick<CountedSql, "exec">;
	kv: {
		get(key: string): unknown;
		put(key: string, value: unknown): void;
	};
	transactionSync<T>(change: () => T): T;
}

/** A row as it was saved, or a key-value record under `value`. */
export type QuotingRow = Record<string, unknown>;

/**
 * The cleaned value, where a changed part of a message loses its signature: it
 * covers the exact text it was issued for, and a provider refuses another.
 */
function unsigned(before: JsonValue, after: JsonValue): JsonValue {
	if (after === before || !after || typeof after !== "object") return after;
	if (!before || typeof before !== "object") return after;
	if (Array.isArray(after))
		return Array.isArray(before) && before.length === after.length
			? after.map((item, at) => unsigned(before[at]!, item))
			: after;
	if (after.type === "text" && typeof after.text === "string")
		return { type: "text", text: after.text };
	if (after.type === "thinking") return { type: "text", text: WITHHELD_ANSWER };
	return Object.fromEntries(
		Object.entries(after).map(([key, item]) => [
			key,
			unsigned((before as Record<string, JsonValue>)[key] ?? null, item),
		]),
	);
}

const withoutQuotes = (value: JsonValue) =>
	unsigned(value, withoutQuotedAnswers(value));

const isJson = (text: string) => {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
};

/** A saved file without quoted answers: one text, one JSON value, or JSON lines. */
export function cleanSavedText(saved: string): string {
	const lines = saved.split("\n");
	if (
		!/^\s*[[{]/.test(saved) ||
		isJson(saved) ||
		!lines.every((line) => !line.trim() || isJson(line))
	)
		return cleanColumn(saved);
	return lines.map(cleanColumn).join("\n");
}

/** A saved column without quoted answers, in the form it was saved in. */
function cleanColumn(saved: string): string {
	if (/^\s*[[{]/.test(saved))
		try {
			const value = JSON.parse(saved) as JsonValue;
			const next = withoutQuotes(value);
			return next === value ? saved : JSON.stringify(next);
		} catch {
			// Not JSON after all: treat it as text.
		}
	return withoutQuotedAnswers(saved);
}

/**
 * Cleans these rows of a table, whoever wrote them, and returns how many held
 * a quoted answer. Run it in the turn that found them.
 */
export function withholdQuotingRows(
	storage: CleanedStorage,
	table: string,
	keys: readonly string[],
	keepOriginal: (key: string, row: QuotingRow) => void,
): number {
	return storage.transactionSync(() => {
		let cleaned = 0;
		for (const key of keys) {
			if (table === KEY_VALUE) {
				const value = storage.kv.get(key) as JsonValue | undefined;
				if (value === undefined) continue;
				const next = withoutQuotes(value);
				if (next === value) continue;
				keepOriginal(key, { value });
				storage.kv.put(key, next);
				cleaned++;
				continue;
			}
			const [row] = storage.sql
				.exec(`SELECT * FROM ${quoted(table)} WHERE rowid = ?`, Number(key))
				.toArray();
			const changed = Object.entries(row ?? {}).flatMap(([column, saved]) => {
				if (typeof saved !== "string") return [];
				const next = cleanColumn(saved);
				return next === saved ? [] : [[column, next] as const];
			});
			if (!changed.length) continue;
			keepOriginal(key, row!);
			storage.sql.exec(
				`UPDATE ${quoted(table)} SET ${changed.map(([column]) => `${quoted(column)} = ?`).join(", ")} WHERE rowid = ?`,
				...changed.map(([, next]) => next),
				Number(key),
			);
			cleaned++;
		}
		return cleaned;
	});
}
