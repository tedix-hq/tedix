import { isRecord } from "@tedix/api-contract/utils/is-record";
import { textContains } from "./codemode-catalog-query";

const CATALOG_SEARCH_PARAMETERS_CHARS = 2_000;

/**
 * Above this many rows an unfiltered search no longer walks input schemas.
 * A schema hit weighs 1 against 4-14 for the other fields, yet on the 16k-tool
 * Connect catalog it was half of each search's CPU and most of its garbage:
 * every term no name or description matched walked all 16k schemas. Connect
 * `discover.search` then failed with Cloudflare 1102 (5 Nov). A namespace
 * filter, or a catalog this size or smaller, still matches parameter names.
 */
const CATALOG_SCHEMA_SEARCH_MAX_ROWS = 4_000;

export function catalogSearchesSchemas(
	catalog: Record<string, Record<string, unknown>>,
	namespaceFiltered = false,
): boolean {
	if (namespaceFiltered) return true;
	let rows = 0;
	for (const tools of Object.values(catalog)) {
		for (const _ in tools) {
			if (++rows > CATALOG_SCHEMA_SEARCH_MAX_ROWS) return false;
		}
	}
	return true;
}

type SchemaIndex = {
	keys: string[];
	matches: Map<string, { matched: boolean; spent: number }>;
};

// Record-owned, bounded indexes avoid repeatedly enumerating or walking a shared
// vendor schema. Catalog schemas belong to an immutable revision snapshot that
// servers sharing the source rows also share, so memoizing per record — not per
// query — lets later searches and later servers skip a walk outright. Wide
// records keep a match memo; the schema root is always indexed since it is the
// entry point every search walks through.
const schemaIndexes = new WeakMap<object, SchemaIndex>();

function schemaIndex(
	value: Record<string, unknown>,
	force = false,
): SchemaIndex | undefined {
	const hit = schemaIndexes.get(value);
	if (hit) return hit;
	// Even an empty key costs three characters in the schema prefix budget.
	const keys = Object.keys(value).slice(
		0,
		Math.ceil(CATALOG_SEARCH_PARAMETERS_CHARS / 3),
	);
	if (!force && keys.length <= 64) return undefined;
	const index = { keys, matches: new Map() };
	schemaIndexes.set(value, index);
	return index;
}

function cacheSchemaMatch(
	index: SchemaIndex,
	key: string,
	match: { matched: boolean; spent: number },
): void {
	if (index.matches.size >= 32) index.matches.clear();
	index.matches.set(key, match);
}

/**
 * Walk the input schema's keys and scalar values in document order, charging
 * each against the same prefix budget the serialized schema used to have.
 */
export function schemaContains(
	schema: unknown,
	term: { patterns: readonly RegExp[]; cacheKey: string },
): boolean {
	let budget = CATALOG_SEARCH_PARAMETERS_CHARS;
	// The first record visited is the schema root itself: it is the entry point
	// of every search over this row, so its walk outcome is always memoized.
	let root = true;
	// Containers are visited through cursors, so a wide schema is read only as
	// far as the budget reaches. A record cursor yields each key, then its value.
	const cursors: SchemaCursor[] = [{ items: [schema], keys: null, index: 0 }];
	while (cursors.length > 0 && budget > 0) {
		const cursor = cursors[cursors.length - 1]!;
		let value: unknown;
		if (cursor.keys) {
			const slot = cursor.index++;
			if (slot >= cursor.keys.length * 2) {
				if (cursor.indexed) {
					cacheSchemaMatch(cursor.indexed.index, cursor.indexed.key, {
						matched: false,
						spent: cursor.indexed.startBudget - budget,
					});
				}
				cursors.pop();
				continue;
			}
			const key = cursor.keys[slot >> 1]!;
			value =
				slot % 2 === 0 ? key : (cursor.items as Record<string, unknown>)[key];
		} else {
			const items = cursor.items as unknown[];
			if (cursor.index >= items.length) {
				cursors.pop();
				continue;
			}
			value = items[cursor.index++];
		}
		if (typeof value === "string") {
			if (textContains(value, term.patterns, budget)) {
				for (const active of cursors) {
					if (active.indexed) {
						cacheSchemaMatch(active.indexed.index, active.indexed.key, {
							matched: true,
							spent: active.indexed.startBudget - budget,
						});
					}
				}
				return true;
			}
			budget -= value.length + 3;
		} else if (typeof value === "number" || typeof value === "boolean") {
			const text = String(value);
			if (textContains(text, term.patterns)) return true;
			budget -= text.length + 1;
		} else if (Array.isArray(value)) {
			budget -= 2;
			cursors.push({ items: value, keys: null, index: 0 });
		} else if (isRecord(value)) {
			budget -= 2;
			const indexed = schemaIndex(value, root);
			const keys =
				indexed?.keys ??
				Object.keys(value).slice(
					0,
					Math.ceil(CATALOG_SEARCH_PARAMETERS_CHARS / 3),
				);
			if (indexed) {
				const cacheKey = `${term.cacheKey}:${budget}`;
				const cached = indexed.matches.get(cacheKey);
				if (cached) {
					if (cached.matched) return true;
					budget -= cached.spent;
					root = false;
					continue;
				}
				cursors.push({
					items: value,
					keys,
					index: 0,
					indexed: { index: indexed, key: cacheKey, startBudget: budget },
				});
			} else {
				cursors.push({ items: value, keys, index: 0 });
			}
			root = false;
		}
	}
	for (const active of cursors) {
		if (active.indexed) {
			cacheSchemaMatch(active.indexed.index, active.indexed.key, {
				matched: false,
				spent: active.indexed.startBudget - budget,
			});
		}
	}
	return false;
}

type SchemaCursor = {
	items: unknown[] | Record<string, unknown>;
	keys: string[] | null;
	index: number;
	indexed?: {
		index: SchemaIndex;
		key: string;
		startBudget: number;
	};
};
