import { createFileRoute } from "@tanstack/react-router";
import { AdminApiKeysPage } from "@/components/admin-api-keys-page";
import { validateAdminApiKeysSearch } from "@/lib/admin-api-keys-search";
import { prefetchAdminApiKeysRoute } from "@/lib/os-route-loaders";
import { ListPending } from "@/routes/-pending";

export const Route = createFileRoute("/_session/_tenant/admin/api-keys")({
	validateSearch: validateAdminApiKeysSearch,
	loaderDeps: ({ search }) => ({
		page: search.page,
		status: search.status,
		environment: search.environment,
	}),
	loader: ({ context, deps }) =>
		prefetchAdminApiKeysRoute(context.queryClient, deps),
	component: AdminApiKeysRoute,
	pendingComponent: ListPending,
});

function AdminApiKeysRoute() {
	const { page, status, environment } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<AdminApiKeysPage
			page={page}
			status={status}
			environment={environment}
			onPageChange={(nextPage) =>
				void navigate({
					search: (prev) => ({ ...prev, page: nextPage }),
				})
			}
			onFilterChange={(filter) =>
				void navigate({ search: (prev) => ({ ...prev, ...filter, page: 1 }) })
			}
		/>
	);
}
