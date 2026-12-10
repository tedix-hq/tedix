import { decodeAuditCursor } from "@tedix/api-contract/schemas/audit-cursor";
import type { SearchSchemaInput } from "@tanstack/react-router";
import * as z from "zod/mini";

/**
 * URL state for /audit. The facet/filter selection and paging live in the
 * search string — shareable, back/forward-correct, prefetchable — never in
 * component state. Catch-style defaults keep a hand-typed or stale value from
 * blocking the navigation: it lands on the unfiltered trail instead of an
 * error page.
 *
 * `zod/mini` for the int (already in the entry chunk via `team-tabs.ts`); the
 * string filters and days are hand-guarded like `canvas-search.ts`,
 * deliberately — this module is reachable from the route config in the shared entry chunk,
 * and `z.string()` would be the first string schema there (~8 KiB minified of
 * new machinery for what one typeof covers).
 */

/**
 * Page size for the audit trail — one contract read per URL-backed page.
 * Twenty keeps the mobile record projection scannable while retaining a dense
 * desktop table and stable server-side cursor windows.
 */
export const AUDIT_PAGE_SIZE = 20;

/** The unfiltered facet-tab value; never sent to the contract. */
export const AUDIT_ALL_RESOURCES = "all";

const pageSchema = z.catch(z.int().check(z.minimum(1)), 1);

/**
 * Server-side exact-match filter values (the query filters with `eq`, not a
 * substring match). Both are open strings in the contract, so any value is
 * accepted — the facet tabs and the free-text escape hatch write the same
 * param. The 255 cap only bounds the URL, mirroring the inputs.
 */
function filterParam(value: unknown, fallback: string): string {
	return typeof value === "string" && value.length <= 255 ? value : fallback;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar day as a date input writes it (`2026-12-01`), else "". */
function dayParam(value: unknown): string {
	return typeof value === "string" &&
		DAY_PATTERN.test(value) &&
		new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)
		? value
		: "";
}

/**
 * The first or last moment of a calendar day in the viewer's time zone, as
 * the contract's ISO timestamp. A range is inclusive of both days.
 */
function dayBoundary(day: string, edge: "start" | "end"): string | undefined {
	if (!dayParam(day)) return undefined;
	const time = edge === "start" ? "00:00:00.000" : "23:59:59.999";
	return new Date(`${day}T${time}`).toISOString();
}

export type AuditSearch = {
	resourceType: string;
	action: string;
	/** Exact actor id: a person, tedi, coding assistant or service. */
	actorId: string;
	/** First day of the range (`YYYY-MM-DD`, local time), or "". */
	from: string;
	/** Last day of the range (`YYYY-MM-DD`, local time), or "". */
	to: string;
	page: number;
	cursors?: string[];
};

/** The filter fields of the URL state, without paging. */
export type AuditFilterValues = Pick<
	AuditSearch,
	"resourceType" | "action" | "actorId" | "from" | "to"
>;

export const AUDIT_DEFAULT_FILTERS: AuditFilterValues = {
	resourceType: AUDIT_ALL_RESOURCES,
	action: "",
	actorId: "",
	from: "",
	to: "",
};

export const AUDIT_DEFAULT_SEARCH: AuditSearch = {
	...AUDIT_DEFAULT_FILTERS,
	page: 1,
};

/** True when any filter narrows the trail; paging is not a filter. */
export function hasAuditFilters(filters: AuditFilterValues): boolean {
	return (
		(filters.resourceType !== AUDIT_ALL_RESOURCES &&
			filters.resourceType.trim() !== "") ||
		filters.action.trim() !== "" ||
		filters.actorId.trim() !== "" ||
		filters.from !== "" ||
		filters.to !== ""
	);
}

/**
 * Function form with the `SearchSchemaInput` marker so links may omit any
 * field (`<Link to="/audit" />`, `search={{ resourceType: "skill" }}`) while
 * readers still get the fully-defaulted output type.
 */
export function validateAuditSearch(
	search: {
		resourceType?: string;
		action?: string;
		actorId?: string;
		from?: string;
		to?: string;
		page?: number;
		cursors?: string[];
	} & SearchSchemaInput,
): AuditSearch {
	const raw = search as Record<string, unknown>;
	return {
		resourceType: filterParam(raw.resourceType, AUDIT_ALL_RESOURCES),
		action: filterParam(raw.action, ""),
		actorId: filterParam(raw.actorId, ""),
		from: dayParam(raw.from),
		to: dayParam(raw.to),
		page: pageSchema.parse(raw.page),
		...(Array.isArray(raw.cursors) &&
		raw.cursors.every(
			(cursor) =>
				typeof cursor === "string" &&
				cursor.length <= 2048 &&
				decodeAuditCursor(cursor),
		)
			? { cursors: raw.cursors }
			: {}),
	};
}

/**
 * True when the URL names the default view — the unfiltered first page. The
 * default view reads through the SAME query as the facet source (see
 * `audit-page.tsx`), so this decides which of the page's two queries is
 * active.
 */
export function isDefaultAuditSearch(search: AuditSearch): boolean {
	return (
		!hasAuditFilters(search) && search.page === 1 && !search.cursors?.length
	);
}

/**
 * The `audit.search` contract input for a non-default view. Filters are
 * trimmed and dropped when empty so the generated query key never encodes a
 * meaningless `action: ""` variant of the same read.
 */
export function auditSearchInput(search: AuditSearch): {
	limit: number;
	offset?: number;
	cursor?: string;
	resourceType?: string;
	action?: string;
	actorId?: string;
	startDate?: string;
	endDate?: string;
} {
	const resourceType =
		search.resourceType === AUDIT_ALL_RESOURCES
			? ""
			: search.resourceType.trim();
	const action = search.action.trim();
	const actorId = search.actorId.trim();
	const startDate = dayBoundary(search.from, "start");
	const endDate = dayBoundary(search.to, "end");
	return {
		limit: AUDIT_PAGE_SIZE,
		...(search.cursors?.length
			? { cursor: search.cursors.at(-1)! }
			: { offset: (search.page - 1) * AUDIT_PAGE_SIZE }),
		...(resourceType ? { resourceType } : {}),
		...(action ? { action } : {}),
		...(actorId ? { actorId } : {}),
		...(startDate ? { startDate } : {}),
		...(endDate ? { endDate } : {}),
	};
}

/**
 * The `audit.export` filters for the current view: the same filters the trail
 * applies, without its paging, so the file holds what the person narrowed to.
 */
export function auditExportFilters(search: AuditSearch): {
	resourceType?: string;
	action?: string;
	actorId?: string;
	startDate?: string;
	endDate?: string;
} {
	const {
		limit: _limit,
		offset: _offset,
		cursor: _cursor,
		...filters
	} = auditSearchInput(search);
	return filters;
}
