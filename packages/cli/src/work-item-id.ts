import type { WorkContext } from "./work";
import { listWorkItems } from "./work-board-pages";
import { type BoardError, isUuid } from "./work-identity";
import { itemsFromList } from "./work-list-rows";

/** Shortest id prefix we will attempt to resolve — below this it's too ambiguous. */
const MIN_ID_PREFIX = 6;

/**
 * True when `token` is neither a full UUID nor obvious garbage, but a plausible
 * work-item id PREFIX we should resolve org-wide: ≥6 hex chars, optionally
 * hyphenated, shorter than a full UUID. A non-hex token (e.g. a slug or a typo
 * with letters outside a-f) is passed through untouched so current behavior and
 * the board's own error message are preserved.
 */
export function isResolvablePrefix(token: string): boolean {
	const t = token.trim();
	if (t.length < MIN_ID_PREFIX || t.length > 35) return false;
	if (!/^[0-9a-f-]+$/i.test(t)) return false;
	return t.replace(/-/g, "").length >= MIN_ID_PREFIX;
}

export class WorkPrefixLookupError extends Error {
	constructor(
		prefix: string,
		readonly boardError: BoardError,
	) {
		super(
			`Could not resolve work item prefix ${prefix}: ${boardError.message}`,
		);
	}
}

/**
 * Resolve a work-item id TOKEN to exactly one full id.
 *   - A full UUID is used as-is (fast path — no network).
 *   - A short hex prefix (≥6 chars) is resolved with ONE server-side-filtered
 *     `work.list_work_items` call (`idPrefix`, limit 2 — two rows are enough to
 *     prove ambiguity):
 *       0 matches  → clear "no work item matches prefix X" error
 *       1 match    → that item's full id
 *       ≥2 matches → "ambiguous prefix X matches N items: <ids+titles>" (never
 *                    guesses which one was meant)
 *   - Any other token (slug/typo) is passed through unchanged so the board's own
 *     validation reports it.
 */
export async function resolveWorkItemId(
	ctx: WorkContext,
	token: string,
): Promise<string> {
	const raw = token.trim();
	if (!raw) return token;
	if (isUuid(raw)) return raw;
	if (!isResolvablePrefix(raw)) return token;

	const prefix = raw.toLowerCase();
	const call = await listWorkItems(ctx, {
		idPrefix: prefix,
		limit: 2,
	});
	if (call.error) {
		throw new WorkPrefixLookupError(raw, call.error);
	}
	const matches = itemsFromList(call.value);
	if (matches.length === 0) {
		throw new Error(`no work item matches prefix ${raw}`);
	}
	if (matches.length > 1) {
		const candidates = matches
			.map((m) => `${String(m.id)} (${String(m.title ?? "").trim()})`)
			.join(", ");
		throw new Error(
			`ambiguous prefix ${raw} matches ${matches.length} items: ${candidates}`,
		);
	}
	const id = String(matches[0]?.id);
	ctx.errorWorkItemId ??= id;
	return id;
}
