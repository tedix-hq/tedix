import { createFileRoute } from "@tanstack/react-router";
import { TeamPage } from "@/components/team-page";
import { validateTeamSearch } from "@/lib/team-tabs";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/team")({
	validateSearch: validateTeamSearch,
	loaderDeps: ({ search }) => ({
		tab: search.tab,
		page: search.page,
		role: search.role,
		status: search.status,
		q: search.q,
		sort: search.sort,
		order: search.order,
	}),
	loader: ({ context, deps }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchTeamRoute }) =>
			prefetchTeamRoute(context.queryClient, deps),
		),
	component: TeamRoute,
	pendingComponent: ListPending,
});

function TeamRoute() {
	const { tab, page, role, status, q, sort, order, invite } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<TeamPage
			tab={tab}
			page={page}
			memberFilters={{ role, status, q }}
			inviting={invite}
			onInviteClose={() =>
				void navigate({
					replace: true,
					search: (previous) => ({ ...previous, invite: undefined }),
				})
			}
			rosterSort={sort ? { key: sort, direction: order ?? "asc" } : undefined}
			onRosterSortChange={(next) =>
				void navigate({
					search: (previous) => ({
						...previous,
						sort: next.key,
						order: next.direction,
						page: 1,
					}),
				})
			}
			onMemberFiltersChange={(filters) =>
				void navigate({
					search: (previous) => ({ ...previous, ...filters, page: 1 }),
				})
			}
			onTabChange={(nextTab) =>
				void navigate({ search: { tab: nextTab, page: 1 } })
			}
			onPageChange={(nextPage) =>
				void navigate({
					search: (previous) => ({ ...previous, page: nextPage }),
				})
			}
		/>
	);
}
