import { createFileRoute, notFound } from "@tanstack/react-router";
import type { ComputersSection } from "@tedix/api-contract/schemas/os-session-apps";
import { OsRouteNotFound } from "@/components/os-route-boundaries";
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { SidebarApp } from "@/components/sidebar-app";
import { prefetchComputersRoute } from "@/lib/os-route-loaders";
import { useDocumentTitle } from "@/lib/use-document-title";
import { computerLimitsSearch } from "@/lib/work-route-search";
import { ListPending } from "@/routes/-pending";

/**
 * The Computers sidebar page. It renders the organization's Computers app
 * (or the built-in one) and keeps the open section in the address:
 * /computers and /computers/limits.
 */
export const Route = createFileRoute("/_session/_tenant/computers/{-$section}")(
	{
		beforeLoad: ({ params }) => {
			if (params.section !== undefined && params.section !== "limits")
				throw notFound();
		},
		validateSearch: computerLimitsSearch,
		loaderDeps: ({ search }) => search,
		loader: ({ context, params, deps }) =>
			prefetchComputersRoute(context.queryClient, {
				section: params.section === "limits" ? "limits" : "computers",
				fullOnly: deps.full === true,
				resourceKey: deps.resourceKey,
			}),
		component: ComputersRoute,
		pendingComponent: ListPending,
		notFoundComponent: OsRouteNotFound,
	},
);

function ComputersRoute() {
	const params = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const section: ComputersSection =
		params.section === "limits" ? "limits" : "computers";
	useDocumentTitle(section === "limits" ? "Limits · Computers" : "Computers");
	return (
		<Page width="full">
			<PageHeader>
				<PageHeading>
					<PageTitle>Computers</PageTitle>
					<PageDescription>
						The computers your agents run on, what each agent is doing, and how
						much of each plan is left.
					</PageDescription>
				</PageHeading>
			</PageHeader>
			<SidebarApp
				page="computers"
				computers={{
					section,
					fullOnly: search.full,
					resourceKey: search.resourceKey,
					onChange: (view) =>
						void navigate({
							params: {
								section: view.section === "limits" ? "limits" : undefined,
							},
							search: {
								resourceKey: undefined,
								full: view.fullOnly || undefined,
							},
						}),
				}}
			/>
		</Page>
	);
}
