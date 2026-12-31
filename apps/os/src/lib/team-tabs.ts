import type { SearchSchemaInput } from "@tanstack/react-router";
import * as z from "zod/mini";

/**
 * URL state for the /team surface. Tabs and roster/member paging live in the search
 * string — shareable, back/forward-correct, prefetchable — never in component
 * state. `z.catch` defaults keep an unrecognized or hand-typed value from
 * blocking the navigation: it lands on the roster instead of an error page.
 *
 * `zod/mini`, deliberately: this schema is reachable from the route config,
 * which lives in the shared entry chunk, and classic `zod` costs ~50 KiB
 * minified there. The functional mini API tree-shakes to a few KiB with
 * identical parse semantics.
 */
const TEAM_TAB_IDS = ["tedis", "members", "roles"] as const;

export type TeamTab = (typeof TEAM_TAB_IDS)[number];

export const TEAM_TABS: readonly { id: TeamTab; label: string }[] = [
	{ id: "tedis", label: "Tedis" },
	{ id: "members", label: "Members" },
	{ id: "roles", label: "Roles" },
];

export const MEMBER_ROLE_FILTERS = [
	"owner",
	"admin",
	"member",
	"viewer",
] as const;
export const MEMBER_STATUS_FILTERS = [
	"active",
	"invited",
	"deactivated",
	"left",
	"removed",
] as const;

/** Roster columns the Tedis tab sorts by; absent keeps the API's name order. */
export const TEDI_ROSTER_SORTS = ["name", "status", "lastActivity"] as const;
export type TediRosterSort = (typeof TEDI_ROSTER_SORTS)[number];

const teamSearchSchema = z.object({
	tab: z.catch(z.enum(TEAM_TAB_IDS), "tedis"),
	/** 1-based page for the Tedis and Members tabs. */
	page: z.catch(z.int().check(z.minimum(1)), 1),
	/** Members tab filters; an unrecognized value falls back to "all". */
	role: z.catch(z.optional(z.enum(MEMBER_ROLE_FILTERS)), undefined),
	status: z.catch(z.optional(z.enum(MEMBER_STATUS_FILTERS)), undefined),
	/** Words from a member's name or email. */
	q: z.catch(z.optional(z.string().check(z.maxLength(200))), undefined),
	/** Opens the invite dialog on the Members tab. */
	invite: z.catch(z.optional(z.boolean()), undefined),
	/** Tedis tab sort column and direction. */
	sort: z.catch(z.optional(z.enum(TEDI_ROSTER_SORTS)), undefined),
	order: z.catch(z.optional(z.enum(["asc", "desc"])), undefined),
});

export type TeamSearch = z.infer<typeof teamSearchSchema>;

/**
 * Function form with the `SearchSchemaInput` marker so links may omit any
 * field (`<Link to="/team" />`, `search={{ tab: "members" }}`) while readers
 * still get the fully-defaulted output type.
 */
export function validateTeamSearch(
	search: {
		tab?: TeamTab;
		page?: number;
		role?: TeamSearch["role"];
		status?: TeamSearch["status"];
		q?: string;
		invite?: boolean;
		sort?: TeamSearch["sort"];
		order?: TeamSearch["order"];
	} & SearchSchemaInput,
): TeamSearch {
	return teamSearchSchema.parse(search);
}

/**
 * The roster read's sort input. The route loader and the page both build it
 * here so the prefetched query and the page's query share one key.
 */
export function tediRosterSortInput(search: {
	sort?: TediRosterSort;
	order?: "asc" | "desc";
}): { sort?: TediRosterSort; order?: "asc" | "desc" } {
	return search.sort ? { sort: search.sort, order: search.order ?? "asc" } : {};
}
