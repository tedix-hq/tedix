import { createFileRoute } from "@tanstack/react-router";
import { TediBehaviorChecks } from "@/components/tedi-behavior-checks";
import { EfficiencyCard } from "@/components/tedi-efficiency";
import { ToolTelemetry } from "@/components/tool-telemetry";

export const Route = createFileRoute(
	"/_session/_tenant/team_/$tediId/telemetry",
)({
	loader: ({ context, params }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchTediTelemetryRoute }) =>
			prefetchTediTelemetryRoute(context.queryClient, params.tediId),
		),
	component: TelemetryRoute,
});

function TelemetryRoute() {
	const { tediId } = Route.useParams();
	return (
		<>
			<EfficiencyCard tediId={tediId} />
			<ToolTelemetry tediId={tediId} />
			<TediBehaviorChecks tediId={tediId} />
		</>
	);
}
