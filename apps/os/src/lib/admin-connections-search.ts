import type { SearchSchemaInput } from "@tanstack/react-router";
import * as z from "zod/mini";

/**
 * URL state for /admin/connections. The status tab and search text live in
 * the search string — shareable, back/forward-correct, prefetchable — never
 * in component state. `z.catch` keeps a hand-typed or stale value from
 * blocking the navigation.
 *
 * `connect` opens setup review on arrival. Capability and named-account
 * selectors retain the exact requirement and credential in server-minted
 * handoff links; scopes support tool requirements outside configured groups.
 * `server` names an MCP server to connect, with `serverName` as its suggested
 * name: Tedix opens its provider, or the filled-in Add dialog without one.
 * `eventSource` asks for a sign-in that can send events, which is a named
 * account and never the organization's default one.
 *
 * `zod/mini`, deliberately: route config lives in the shared entry chunk
 * (see `admin-api-keys-search.ts`).
 */
const CONNECTION_STATUS_FILTERS = [
	"used",
	"all",
	"connected",
	"not_connected",
	"attention",
	"unused",
] as const;

export type ConnectionStatusFilter = (typeof CONNECTION_STATUS_FILTERS)[number];

const adminConnectionsSearchSchema = z.object({
	q: z.catch(z.string(), ""),
	view: z.catch(z.optional(z.enum(["accounts", "access"])), undefined),
	status: z.catch(z.enum(CONNECTION_STATUS_FILTERS), "all"),
	connect: z.catch(z.optional(z.string()), undefined),
	check: z.catch(z.optional(z.string()), undefined),
	capability: z.catch(z.optional(z.string()), undefined),
	connectionInstanceId: z.catch(z.optional(z.string()), undefined),
	scopes: z.catch(z.optional(z.string()), undefined),
	eventSource: z.catch(z.optional(z.boolean()), undefined),
	server: z.catch(
		z.optional(
			z.string().check(
				z.maxLength(2048),
				z.refine((value) => URL.parse(value)?.protocol === "https:"),
			),
		),
		undefined,
	),
	serverName: z.catch(
		z.optional(z.string().check(z.maxLength(100))),
		undefined,
	),
});

export type AdminConnectionsSearch = z.infer<
	typeof adminConnectionsSearchSchema
>;

export function connectionsAccountTarget({
	check,
	connect,
	connectionInstanceId,
}: AdminConnectionsSearch) {
	const providerId = check ?? connect;
	return {
		...(providerId ? { providerId } : {}),
		...(check ? { connectionInstanceId: connectionInstanceId ?? null } : {}),
	};
}

/**
 * Function form with the `SearchSchemaInput` marker so links may omit every
 * field (`<Link to="/admin/connections" />`) while readers still get the
 * fully-defaulted output type.
 */
export function validateAdminConnectionsSearch(
	search: {
		q?: string;
		view?: "accounts" | "access";
		status?: ConnectionStatusFilter;
		connect?: string;
		check?: string;
		capability?: string;
		connectionInstanceId?: string;
		scopes?: string;
		eventSource?: boolean;
		server?: string;
		serverName?: string;
	} & SearchSchemaInput,
): AdminConnectionsSearch {
	return adminConnectionsSearchSchema.parse(search);
}

export function updateConnectionsSearch(
	previous: AdminConnectionsSearch,
	patch: Partial<AdminConnectionsSearch>,
) {
	const next = { ...previous, ...patch };
	return {
		...next,
		q: next.q || undefined,
		view: next.view === "accounts" ? undefined : next.view,
		status: next.status === "all" ? undefined : next.status,
	};
}
