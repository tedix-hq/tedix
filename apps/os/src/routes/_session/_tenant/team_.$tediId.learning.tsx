import { createFileRoute } from "@tanstack/react-router";
import { HarnessHistory } from "@/components/harness-history";
import { ConfiguredApp } from "@/components/configured-app";
import { LearningEvidence } from "@/components/learning-evidence";
import { LearningImprovements } from "@/components/learning-improvements";
import { SKILL_WORKSHOP_ENTRY } from "@/components/skill-diagnostic-app-entries";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useInstalledApp } from "@/lib/use-work-apps";
import {
	canViewKernelTraces,
	KERNEL_TRACES_ENTRY,
} from "@tedix/api-contract/schemas/os-kernel-traces";

export const Route = createFileRoute(
	"/_session/_tenant/team_/$tediId/learning",
)({
	loader: ({ context, params }) =>
		import("@/lib/tedi-route-loaders").then(({ prefetchTediLearningRoute }) =>
			prefetchTediLearningRoute(context.queryClient, params.tediId),
		),
	component: LearningRoute,
});

function LearningRoute() {
	const { tediId } = Route.useParams();
	const { data: context } = useOsOperationalContext();
	const organizationId = context?.organization.id;
	const admin = canViewKernelTraces(context?.authority?.role);
	const kernelTraces = useInstalledApp(KERNEL_TRACES_ENTRY, admin);
	return (
		<>
			{organizationId ? (
				<WorkspaceAppRenderer
					manifest={{
						entry: SKILL_WORKSHOP_ENTRY,
						capabilities: [],
						config: { organizationId, tediId },
					}}
				/>
			) : null}
			<LearningEvidence tediId={tediId} />
			<LearningImprovements tediId={tediId} />
			<HarnessHistory tediId={tediId} />
			{admin && (
				<ConfiguredApp
					lookup={kernelTraces}
					fallback={{
						entry: KERNEL_TRACES_ENTRY,
						capabilities: [],
						config: { version: 1 },
					}}
					failureTitle="Could not load Home run records"
				/>
			)}
		</>
	);
}
