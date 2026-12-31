import type { QueryClient } from "@tanstack/react-query";
import type {
	MemberRole,
	MemberStatus,
} from "@tedix/api-contract/schemas/organization";
import { type TediRosterSort, tediRosterSortInput } from "@/lib/team-tabs";
import { notFound, redirect } from "@tanstack/react-router";
import {
	installedAppsQueryOptions,
	tediAppAssignmentsQueryOptions,
} from "@/lib/query-options/apps";
import {
	MEMBERS_PAGE_SIZE,
	membersListQueryOptions,
	operationalContextQueryOptions,
} from "@/lib/query-options/admin";
import {
	earnedDelegationProfileQueryOptions,
	behaviorChecksQueryOptions,
	modelCatalogQueryOptions,
	runtimeEventsQueryOptions,
	tediPermissionsQueryOptions,
	tediDetailQueryOptions,
	tediDomainsQueryOptions,
	tediEmailAddressesQueryOptions,
	tediEmailInboxQueryOptions,
	tediRosterQueryOptions,
	tediRuntimeStatusQueryOptions,
	tediSecretsQueryOptions,
	TEDI_ROSTER_LIMIT,
} from "@/lib/query-options/tedis";
import {
	latestGrowthSnapshotQueryOptions,
	learningImprovementsQueryOptions,
	recurringLearningIssuesQueryOptions,
	tediExpertiseQueryOptions,
	tediCoreMemoryQueryOptions,
	tediKnowledgeMapQueryOptions,
} from "@/lib/query-options/memory";
import {
	activeHarnessVersionQueryOptions,
	harnessEvalRunsQueryOptions,
	harnessVersionsQueryOptions,
} from "@/lib/query-options/harness";
import { tediRationaleQueryOptions } from "@/lib/query-options/runs";
import { isUuidRouteParam, UUID_ROUTE_PARAM } from "@/lib/route-params";

export async function prefetchTeamRoute(
	queryClient: QueryClient,
	deps: {
		tab: "tedis" | "members" | "roles";
		page: number;
		role?: MemberRole;
		status?: MemberStatus | "removed";
		q?: string;
		sort?: TediRosterSort;
		order?: "asc" | "desc";
	} = {
		tab: "tedis",
		page: 1,
	},
) {
	const reads: Promise<unknown>[] = [];
	if (deps.tab === "tedis") {
		// Let Team render its tabs and loading state while the roster loads.
		void queryClient.prefetchQuery(
			tediRosterQueryOptions(TEDI_ROSTER_LIMIT, {
				offset: (deps.page - 1) * TEDI_ROSTER_LIMIT,
				...tediRosterSortInput(deps),
			}),
		);
	}
	if (deps.tab === "members") {
		// The members read needs the credential-resolved organization id first.
		// Both reads stay inside the allSettled so a failed context or members
		// read lands on the page with its own error state instead of blocking
		// the navigation.
		reads.push(
			queryClient
				.ensureQueryData(operationalContextQueryOptions())
				.then((context) => {
					if (
						!context.authority.permissions.includes("team:read") ||
						deps.status === "removed"
					)
						return;
					return queryClient.ensureQueryData(
						membersListQueryOptions({
							organizationId: context.organization.id,
							limit: MEMBERS_PAGE_SIZE,
							offset: (deps.page - 1) * MEMBERS_PAGE_SIZE,
							...(deps.role ? { role: deps.role } : {}),
							...(deps.status ? { status: deps.status } : {}),
							...(deps.q ? { search: deps.q } : {}),
						}),
					);
				}),
		);
	}
	await Promise.allSettled(reads);
}

export async function prefetchCreateTediRoute(queryClient: QueryClient) {
	// Model availability and caller authority are independent first-paint reads.
	// Runtime/policy/workspace-template profiles are server-bound to the three
	// system defaults by `tedis.create`; there is no client-selected profile read.
	await Promise.allSettled([
		queryClient.ensureQueryData(modelCatalogQueryOptions()),
		queryClient.ensureQueryData(operationalContextQueryOptions()),
	]);
}

/** The shape `tedis.create` accepts for a slug. */
const TEDI_SLUG_ROUTE_PARAM = /^[a-z0-9-]{1,50}$/;
const TEDI_SLUG_LOOKUP_PAGES = 5;

/** The id of the live tedi with exactly this slug, or undefined. */
async function findTediIdBySlug(
	queryClient: QueryClient,
	slug: string,
): Promise<string | undefined> {
	// Roster search matches slugs by substring; page until the exact one shows.
	for (let page = 0; page < TEDI_SLUG_LOOKUP_PAGES; page++) {
		const roster = await queryClient.fetchQuery(
			tediRosterQueryOptions(100, { search: slug, offset: page * 100 }),
		);
		const match = roster.data.find((tedi) => tedi.slug === slug);
		if (match) return match.id;
		if ((page + 1) * 100 >= roster.pagination.total) return undefined;
	}
	return undefined;
}

/**
 * `/team/<slug>` is the address people type and link; the tedi's id is the
 * canonical one. Swap the first path segment after `/team/` for the id and
 * keep the rest, so `/team/cto/settings` lands on that tedi's settings.
 */
async function redirectTediSlug(
	queryClient: QueryClient,
	param: string,
	location: { pathname: string; searchStr: string; hash: string },
): Promise<never> {
	const slug = param.toLowerCase();
	if (!TEDI_SLUG_ROUTE_PARAM.test(slug)) throw notFound();
	const id = await findTediIdBySlug(queryClient, slug);
	if (!id) throw notFound();
	const prefix = `/team/${encodeURIComponent(param)}`;
	const rest = location.pathname.startsWith(prefix)
		? location.pathname.slice(prefix.length)
		: "";
	throw redirect({
		href: `/team/${id}${rest}${location.searchStr}${location.hash ? `#${location.hash}` : ""}`,
		replace: true,
	});
}

export async function prefetchTediDetailRoute(
	queryClient: QueryClient,
	tediId: string,
	location: { pathname: string; searchStr: string; hash: string },
) {
	if (!UUID_ROUTE_PARAM.test(tediId)) {
		return redirectTediSlug(queryClient, tediId, location);
	}
	const id = tediId;
	void queryClient.prefetchQuery(activeHarnessVersionQueryOptions(id));
	await queryClient
		.ensureQueryData(tediDetailQueryOptions(id))
		.catch(() => undefined);
	return { tediId: id };
}

export async function prefetchTediAuthorityRoute(
	queryClient: QueryClient,
	tediId: string,
) {
	if (!isUuidRouteParam(tediId)) return;
	await Promise.allSettled([
		queryClient.ensureQueryData(earnedDelegationProfileQueryOptions(tediId)),
		queryClient.ensureQueryData(tediPermissionsQueryOptions(tediId)),
	]);
}

export async function prefetchTediTelemetryRoute(
	queryClient: QueryClient,
	tediId: string,
) {
	if (!isUuidRouteParam(tediId)) return;
	await Promise.allSettled([
		queryClient.ensureQueryData(
			runtimeEventsQueryOptions({
				tediId,
				kind: "tool.completed",
				limit: 40,
			}),
		),
		queryClient.ensureQueryData(
			runtimeEventsQueryOptions({ tediId, kind: "tool.failed", limit: 40 }),
		),
		queryClient
			.ensureQueryData(operationalContextQueryOptions())
			.then((context) =>
				queryClient.ensureQueryData(
					behaviorChecksQueryOptions(context.organization.id),
				),
			),
	]);
}

export async function prefetchTediLearningRoute(
	queryClient: QueryClient,
	tediId: string,
) {
	if (!isUuidRouteParam(tediId)) return;
	await Promise.allSettled([
		queryClient.ensureQueryData(tediExpertiseQueryOptions(tediId)),
		queryClient.ensureQueryData(latestGrowthSnapshotQueryOptions(tediId)),
		queryClient.ensureQueryData(recurringLearningIssuesQueryOptions(tediId)),
		queryClient.ensureQueryData(learningImprovementsQueryOptions(tediId)),
		queryClient.ensureQueryData(harnessVersionsQueryOptions(tediId)),
		queryClient.ensureQueryData(harnessEvalRunsQueryOptions(tediId)),
	]);
}

export async function prefetchTediMemoryRoute(
	queryClient: QueryClient,
	tediId: string,
) {
	if (!isUuidRouteParam(tediId)) return;
	await Promise.allSettled([
		queryClient.ensureQueryData(tediCoreMemoryQueryOptions(tediId)),
		queryClient.ensureQueryData(tediKnowledgeMapQueryOptions(tediId, 2, 60)),
		queryClient.ensureQueryData(tediRationaleQueryOptions(tediId, 25)),
	]);
}

/**
 * Warm the mailbox reads without holding first paint on them. No read decides
 * this route — a param whose shape cannot name a tedi is skipped here (child
 * loaders run alongside the parent's slug redirect), and every mailbox card renders its own pending/error/retry state.
 * Awaiting the three independent reads parked first paint on the SLOWEST of
 * them, retry ladder included; prefetching keeps the requests in flight
 * against the exact cache entries the surface subscribes to.
 */
export function prefetchTediMailboxRoute(
	queryClient: QueryClient,
	tediId: string,
) {
	if (!isUuidRouteParam(tediId)) return;
	void queryClient.prefetchQuery(tediDetailQueryOptions(tediId));
	void queryClient.prefetchQuery(tediEmailAddressesQueryOptions(tediId));
	void queryClient.prefetchInfiniteQuery(tediEmailInboxQueryOptions(tediId));
}

export async function prefetchTediSettingsRoute(
	queryClient: QueryClient,
	tediId: string,
) {
	if (!isUuidRouteParam(tediId)) return;
	const context = await queryClient
		.ensureQueryData(operationalContextQueryOptions())
		.catch(() => undefined);
	const reads: Promise<unknown>[] = [
		queryClient.ensureQueryData(tediDetailQueryOptions(tediId)),
		queryClient.ensureQueryData(tediRuntimeStatusQueryOptions(tediId)),
		queryClient.ensureQueryData(modelCatalogQueryOptions(tediId)),
		queryClient.ensureQueryData(tediDomainsQueryOptions(tediId)),
		queryClient.ensureQueryData(tediAppAssignmentsQueryOptions(tediId)),
		queryClient.ensureInfiniteQueryData(installedAppsQueryOptions()),
	];
	const permissions: readonly string[] = context?.authority.permissions ?? [];
	if (
		permissions.includes("secrets:manage") ||
		permissions.includes("tools:read")
	) {
		reads.push(queryClient.ensureQueryData(tediSecretsQueryOptions(tediId)));
	}
	await Promise.allSettled(reads);
}
