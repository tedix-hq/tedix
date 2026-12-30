import type { QueryClient } from "@tanstack/react-query";
import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-gadgets";
import { ComputersApp, UsageApp } from "@/components/sidebar-page-code";
import { isLocalSession } from "@/lib/local-inference";
import { notFound } from "@tanstack/react-router";
import type { connectionsAccountTarget } from "@/lib/admin-connections-search";
import {
	AUDIT_DEFAULT_SEARCH,
	AUDIT_PAGE_SIZE,
	type AuditSearch,
	auditSearchInput,
	isDefaultAuditSearch,
} from "@/lib/audit-search";
import {
	type AdminPaymentsSearch,
	paymentsEventsInput,
	paymentsPoliciesInput,
	paymentsSummaryInput,
} from "@/lib/admin-payments-search";
import {
	catalogAppDetailQueryOptions,
	catalogCategoriesQueryOptions,
	catalogListQueryOptions,
	installedAppEligibilityQueryOptions,
} from "@/lib/query-options/apps";
import {
	API_KEYS_PAGE_SIZE,
	apiKeyListQueryOptions,
	auditSearchQueryOptions,
	EXPIRING_API_KEYS_WINDOW_DAYS,
	expiringApiKeysQueryOptions,
	operationalContextQueryOptions,
	organizationDetailQueryOptions,
	organizationFeaturesQueryOptions,
} from "@/lib/query-options/admin";
import {
	billingOverviewQueryOptions,
	mcpPaymentsEventsQueryOptions,
	mcpPaymentsPoliciesQueryOptions,
	mcpPaymentsSpendSummaryQueryOptions,
	myCreditsQueryOptions,
} from "@/lib/query-options/billing";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
	installedAppConnectionsQueryOptions,
} from "@/lib/query-options/connections";
import {
	SKILL_CATALOG_LIMIT,
	skillCatalogQueryOptions,
	skillDetailQueryOptions,
	skillReliabilityQueryOptions,
	skillRevisionsQueryOptions,
	skillRunsQueryOptions,
	skillSpecificSchedulesQueryOptions,
	workflowDefinitionHealthQueryOptions,
	workflowDefinitionsQueryOptions,
	WORKFLOW_DEFINITIONS_LIMIT,
} from "@/lib/query-options/skills";
import {
	dispatcherHealthQueryOptions,
	workResourcePoolsQueryOptions,
	workRunnerAttemptsQueryOptions,
	workRunningAttemptsQueryOptions,
} from "@/lib/query-options/work-operations";
import { sidebarAppQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	SKILLS_PAGE_SIZE,
	skillArchiveFilter,
	type SkillsSearch,
} from "@/lib/skills-search";
import type { CatalogRouteSearch } from "@/lib/catalog-search";
import { catalogListInput } from "@/lib/catalog-search";
import {
	requireUuidRouteParam,
	withFirstPaintDeadline,
} from "@/lib/route-params";

export async function prefetchAdminApiKeysRoute(
	queryClient: QueryClient,
	deps: {
		page: number;
		status?: "active" | "revoked" | "expired";
		environment?: "test" | "live";
	} = { page: 1 },
) {
	// Both reads need the credential-resolved organization id first. Everything
	// stays catch-tolerant: a failed context or key read lands on the page with
	// its own error state instead of blocking the navigation.
	await queryClient
		.ensureQueryData(operationalContextQueryOptions())
		.then((context) =>
			Promise.allSettled([
				queryClient.ensureQueryData(
					apiKeyListQueryOptions({
						organizationId: context.organization.id,
						limit: API_KEYS_PAGE_SIZE,
						offset: (deps.page - 1) * API_KEYS_PAGE_SIZE,
						status: deps.status,
						environment: deps.environment,
					}),
				),
				queryClient.ensureQueryData(
					expiringApiKeysQueryOptions(
						context.organization.id,
						EXPIRING_API_KEYS_WINDOW_DAYS,
					),
				),
			]),
		)
		.catch(() => undefined);
}

export async function prefetchAdminConnectionsRoute(
	queryClient: QueryClient,
	scope: "organization" | "personal",
	target: ReturnType<typeof connectionsAccountTarget>,
) {
	const input = { ...connectionsPageInput(scope), ...target };
	const checked = queryClient.ensureQueryData(
		connectionsOverviewQueryOptions(input),
	);
	if (target.providerId) {
		await checked.catch(() => undefined);
		return;
	}
	// The page opens on whichever answers first and fills in the rest.
	await Promise.any([
		checked,
		queryClient.ensureInfiniteQueryData(
			installedAppConnectionsQueryOptions(scope),
		),
	]).catch(() => undefined);
}

export async function prefetchAdminOrganizationRoute(queryClient: QueryClient) {
	await queryClient
		.ensureQueryData(operationalContextQueryOptions())
		.then((context) =>
			Promise.allSettled([
				queryClient.ensureQueryData(
					organizationDetailQueryOptions(context.organization.id),
				),
				queryClient.ensureQueryData(
					organizationFeaturesQueryOptions(context.organization.id),
				),
			]),
		)
		.catch(() => undefined);
}

export async function prefetchAdminBillingRoute(queryClient: QueryClient) {
	if (isLocalSession()) return;
	await withFirstPaintDeadline(
		queryClient
			.ensureQueryData(operationalContextQueryOptions())
			.then((context) =>
				context.authority.permissions.includes("billing:manage")
					? queryClient.ensureQueryData(billingOverviewQueryOptions())
					: undefined,
			)
			.catch(() => undefined),
	);
}

export async function prefetchAdminPaymentsRoute(
	queryClient: QueryClient,
	deps: AdminPaymentsSearch,
) {
	const context = await queryClient
		.ensureQueryData(operationalContextQueryOptions())
		.catch(() => undefined);
	if (!context?.authority.permissions.includes("billing:manage")) return;

	// Three independent org-scoped reads built through the SAME input builders
	// the surface uses, so the loader warms the exact generated keys the page
	// reads. The open receipt is deliberately not prefetched: only a settled
	// event carries one and the sheet renders its own pending state.
	await Promise.allSettled([
		queryClient.ensureQueryData(
			mcpPaymentsEventsQueryOptions(paymentsEventsInput(deps)),
		),
		queryClient.ensureQueryData(
			mcpPaymentsSpendSummaryQueryOptions(paymentsSummaryInput(deps)),
		),
		queryClient.ensureQueryData(
			mcpPaymentsPoliciesQueryOptions(paymentsPoliciesInput(deps)),
		),
	]);
}

export async function prefetchAuditRoute(
	queryClient: QueryClient,
	deps: AuditSearch = AUDIT_DEFAULT_SEARCH,
) {
	// The unfiltered first page is both the default view and the facet source
	// (see audit-page.tsx), so it always warms; a narrowed or paged deep link
	// warms its own read alongside it. Both stay catch-tolerant: a failed read
	// lands on the page with its own error state instead of blocking the
	// navigation.
	const reads: Promise<unknown>[] = [
		queryClient.ensureQueryData(
			auditSearchQueryOptions({ limit: AUDIT_PAGE_SIZE }),
		),
	];
	if (!isDefaultAuditSearch(deps)) {
		reads.push(
			queryClient.ensureQueryData(
				auditSearchQueryOptions(auditSearchInput(deps)),
			),
		);
	}
	await Promise.allSettled(reads);
}

export async function prefetchSkillsRoute(
	queryClient: QueryClient,
	search?: SkillsSearch,
) {
	if (!search) {
		await Promise.allSettled([
			queryClient.ensureQueryData(
				skillCatalogQueryOptions(SKILL_CATALOG_LIMIT),
			),
			queryClient.ensureQueryData(
				workflowDefinitionHealthQueryOptions(WORKFLOW_DEFINITIONS_LIMIT),
			),
		]);
		return;
	}
	const input = {
		limit: SKILLS_PAGE_SIZE,
		offset: (search.page - 1) * SKILLS_PAGE_SIZE,
		query: search.q || undefined,
	};
	const reads =
		search.section === "skills"
			? [
					queryClient.ensureQueryData(
						skillCatalogQueryOptions({
							...input,
							query: search.q.trim() || undefined,
							...skillArchiveFilter(search),
							excludeImprovements: true,
							catalogView: search.catalogView,
						}),
					),
				]
			: search.section === "workflows"
				? [
						queryClient.ensureQueryData(
							workflowDefinitionsQueryOptions({
								...input,
								excludeImprovements: true,
							}),
						),
					]
				: [];
	await Promise.allSettled(reads);
}

export async function prefetchSkillDetailRoute(
	queryClient: QueryClient,
	skillId: string,
) {
	const validatedSkillId = requireUuidRouteParam(skillId);
	await withFirstPaintDeadline(
		queryClient.ensureQueryData(skillDetailQueryOptions(validatedSkillId)),
	);
	return { skillId: validatedSkillId };
}

export async function prefetchSkillOverviewRoute(
	queryClient: QueryClient,
	skillId: string,
) {
	await Promise.allSettled([
		queryClient.ensureQueryData(skillReliabilityQueryOptions(skillId)),
		queryClient.ensureQueryData(skillRunsQueryOptions(skillId)),
	]);
}

export async function prefetchSkillRunsRoute(
	queryClient: QueryClient,
	skillId: string,
	filter?: Parameters<typeof skillRunsQueryOptions>[1],
) {
	await queryClient
		.ensureQueryData(skillRunsQueryOptions(skillId, filter))
		.catch(() => undefined);
}

export async function prefetchSkillVersionsRoute(
	queryClient: QueryClient,
	skillId: string,
) {
	await queryClient
		.ensureQueryData(skillRevisionsQueryOptions(skillId))
		.catch(() => undefined);
}

export async function prefetchSkillSettingsRoute(
	queryClient: QueryClient,
	skillId: string,
) {
	await Promise.allSettled([
		queryClient.ensureQueryData(skillSpecificSchedulesQueryOptions(skillId)),
		queryClient.ensureQueryData(installedAppEligibilityQueryOptions()),
	]);
}

export async function prefetchSkillSourceRoute(
	queryClient: QueryClient,
	skillId: string,
) {
	await queryClient
		.ensureQueryData(skillRunsQueryOptions(skillId))
		.catch(() => undefined);
}

/** The sidebar page opens on the organization's app, then the section it shows. */
export async function prefetchSidebarAppRoute(
	queryClient: QueryClient,
	view: {
		page: OsSidebarPage;
		section?: string;
		fullOnly: boolean;
		resourceKey?: string;
	},
) {
	// The built-in Computers app opens on computer reports; attempts fill in
	// tool names, titles and outcomes once they arrive.
	const computers = view.page === "computers";
	if (computers && view.section === undefined) {
		void queryClient.prefetchQuery(workRunnerAttemptsQueryOptions());
		void queryClient.prefetchQuery(workRunningAttemptsQueryOptions());
	}
	// The page's own code and figures load beside the lookup.
	const authority = queryClient.getQueryState(
		operationalContextQueryOptions().queryKey,
	);
	if (
		view.page === "usage" &&
		view.section === undefined &&
		authority?.status === "success" &&
		authority.fetchStatus === "idle" &&
		!authority.isInvalidated
	) {
		if (authority.data?.authority.permissions.includes("billing:read"))
			void queryClient.prefetchQuery(billingOverviewQueryOptions());
		else if (authority.data?.panelAccess?.myCredits)
			void queryClient.prefetchQuery(myCreditsQueryOptions());
	}
	await Promise.allSettled([
		queryClient.ensureQueryData(sidebarAppQueryOptions(view.page)),
		(computers ? ComputersApp : UsageApp).preload(),
		computers && view.section === undefined
			? queryClient.ensureQueryData(dispatcherHealthQueryOptions())
			: null,
		computers && view.section === "limits"
			? queryClient.ensureQueryData(
					workResourcePoolsQueryOptions(
						undefined,
						view.resourceKey,
						view.fullOnly,
					),
				)
			: null,
	]);
}

export async function prefetchCatalogRoute(
	queryClient: QueryClient,
	search: CatalogRouteSearch,
) {
	const input = catalogListInput(search);
	void queryClient.prefetchQuery(catalogCategoriesQueryOptions());
	await queryClient
		.ensureQueryData(catalogListQueryOptions(input))
		.catch(() => undefined);
}

export async function prefetchCatalogDetailRoute(
	queryClient: QueryClient,
	slug: string,
) {
	if (!slug || slug.length > 256 || slug.trim() !== slug) throw notFound();
	const app = await queryClient.ensureQueryData(
		catalogAppDetailQueryOptions(slug),
	);
	if (!app) throw notFound();
	return { slug };
}
