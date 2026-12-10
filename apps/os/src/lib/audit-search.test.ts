import { encodeAuditCursor } from "@tedix/api-contract/schemas/audit-cursor";
import { describe, expect, it } from "vite-plus/test";
import {
	AUDIT_ALL_RESOURCES,
	AUDIT_DEFAULT_SEARCH,
	AUDIT_PAGE_SIZE,
	auditExportFilters,
	auditSearchInput,
	isDefaultAuditSearch,
	validateAuditSearch,
} from "./audit-search";

/** URL search values arrive untyped; the marker brand exists only for links. */
const parseSearch = (search: Record<string, unknown>) =>
	validateAuditSearch(search as Parameters<typeof validateAuditSearch>[0]);

describe("validateAuditSearch", () => {
	it("defaults every omitted field to the unfiltered first page", () => {
		expect(parseSearch({})).toEqual(AUDIT_DEFAULT_SEARCH);
	});

	it("keeps valid filter and paging values", () => {
		expect(
			parseSearch({
				resourceType: "skill",
				action: "record_skill",
				page: 3,
			}),
		).toEqual({
			...AUDIT_DEFAULT_SEARCH,
			resourceType: "skill",
			action: "record_skill",
			page: 3,
		});
	});

	it("keeps an actor id and calendar days", () => {
		expect(
			parseSearch({ actorId: "user-1", from: "2026-12-01", to: "2026-12-09" }),
		).toEqual({
			...AUDIT_DEFAULT_SEARCH,
			actorId: "user-1",
			from: "2026-12-01",
			to: "2026-12-09",
		});
	});

	it("lands hand-typed junk on the default instead of an error page", () => {
		expect(parseSearch({ resourceType: 42, action: ["x"], page: 0 })).toEqual(
			AUDIT_DEFAULT_SEARCH,
		);
		expect(parseSearch({ page: -5 }).page).toBe(1);
		expect(parseSearch({ resourceType: "a".repeat(256) }).resourceType).toBe(
			AUDIT_ALL_RESOURCES,
		);
		expect(
			parseSearch({ actorId: 7, from: "2026-02-31", to: "yesterday" }),
		).toEqual(AUDIT_DEFAULT_SEARCH);
	});
});

describe("isDefaultAuditSearch", () => {
	it("treats the unfiltered first page as the default view", () => {
		expect(isDefaultAuditSearch(AUDIT_DEFAULT_SEARCH)).toBe(true);
		// Whitespace-only values are the same read as no filter.
		expect(
			isDefaultAuditSearch({
				...AUDIT_DEFAULT_SEARCH,
				resourceType: "  ",
				action: " ",
				actorId: " ",
			}),
		).toBe(true);
	});

	it("marks any filter or later page as non-default", () => {
		expect(
			isDefaultAuditSearch({ ...AUDIT_DEFAULT_SEARCH, resourceType: "app" }),
		).toBe(false);
		expect(
			isDefaultAuditSearch({ ...AUDIT_DEFAULT_SEARCH, action: "user.login" }),
		).toBe(false);
		expect(isDefaultAuditSearch({ ...AUDIT_DEFAULT_SEARCH, page: 2 })).toBe(
			false,
		);
		for (const filter of [
			{ actorId: "user-1" },
			{ from: "2026-12-01" },
			{ to: "2026-12-09" },
		])
			expect(isDefaultAuditSearch({ ...AUDIT_DEFAULT_SEARCH, ...filter })).toBe(
				false,
			);
	});
});

describe("auditSearchInput", () => {
	it("maps 1-based pages onto contract offsets", () => {
		expect(auditSearchInput(AUDIT_DEFAULT_SEARCH)).toEqual({
			limit: AUDIT_PAGE_SIZE,
			offset: 0,
		});
		expect(auditSearchInput({ ...AUDIT_DEFAULT_SEARCH, page: 3 }).offset).toBe(
			2 * AUDIT_PAGE_SIZE,
		);
	});

	it("drops empty filters so no meaningless key variant is generated", () => {
		const input = auditSearchInput({
			...AUDIT_DEFAULT_SEARCH,
			action: "  ",
			actorId: " ",
			page: 2,
		});
		expect(input).toEqual({
			limit: AUDIT_PAGE_SIZE,
			offset: AUDIT_PAGE_SIZE,
		});
	});

	it("trims and forwards real filters", () => {
		expect(
			auditSearchInput({
				resourceType: " skill ",
				action: " record_skill ",
				actorId: " user-1 ",
				from: "2026-12-01",
				to: "2026-12-09",
				page: 1,
			}),
		).toEqual({
			limit: AUDIT_PAGE_SIZE,
			offset: 0,
			resourceType: "skill",
			action: "record_skill",
			actorId: "user-1",
			// Both days are whole local days, so the range includes the last one.
			startDate: new Date("2026-12-01T00:00:00.000").toISOString(),
			endDate: new Date("2026-12-09T23:59:59.999").toISOString(),
		});
	});
});

describe("auditExportFilters", () => {
	it("exports the applied filters without the page window", () => {
		expect(
			auditExportFilters({
				resourceType: " skill ",
				action: "record_skill",
				actorId: "user-1",
				from: "2026-12-01",
				to: "",
				page: 3,
			}),
		).toEqual({
			resourceType: "skill",
			action: "record_skill",
			actorId: "user-1",
			startDate: new Date("2026-12-01T00:00:00.000").toISOString(),
		});
	});

	it("sends no filters for the unfiltered trail", () => {
		expect(auditExportFilters(AUDIT_DEFAULT_SEARCH)).toEqual({});
	});
});

it("keeps cursor history in the URL, uses the last cursor and excludes it from export", () => {
	const cursor = encodeAuditCursor({
		timestamp: "2026-11-01T00:00:00Z",
		id: "event-a",
	});
	const search = parseSearch({
		page: 2,
		cursors: [cursor],
		action: "organization.secret.set",
	});
	expect(search.cursors).toEqual([cursor]);
	expect(auditSearchInput(search)).toEqual({
		limit: AUDIT_PAGE_SIZE,
		cursor,
		action: "organization.secret.set",
	});
	expect(auditExportFilters(search)).toEqual({
		action: "organization.secret.set",
	});
	expect(parseSearch({ cursors: ["invalid"] }).cursors).toBeUndefined();
});
