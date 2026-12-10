import { createFileRoute } from "@tanstack/react-router";
import { TediOverview } from "@/components/tedi-detail";
import { validateMachineCallsSearch } from "@/lib/machine-calls-search";

export const Route = createFileRoute("/_session/_tenant/team_/$tediId/")({
	validateSearch: validateMachineCallsSearch,
	component: OverviewRoute,
});

function OverviewRoute() {
	const { tediId } = Route.useParams();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<TediOverview
			tediId={tediId}
			machineCalls={search}
			onMachineCallsChange={(next) =>
				void navigate({ search: next, replace: true, resetScroll: false })
			}
		/>
	);
}
