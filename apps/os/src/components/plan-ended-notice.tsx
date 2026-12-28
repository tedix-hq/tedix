import { useQuery } from "@tanstack/react-query";
import { Alert } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { isLocalSession } from "@/lib/local-inference";
import { PLAN_ENDED_TITLE, planHasEnded } from "@/lib/plan-ended";
import { runtimeEntitlementsQueryOptions } from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function PlanEndedNotice() {
	const context = useOsOperationalContext();
	const canManageBilling =
		context.data?.authority.permissions.includes("billing:manage") ?? false;
	return (
		<Alert
			variant="warning"
			data-plan-ended
			title={PLAN_ENDED_TITLE}
			description={
				<>
					Tedis and AI replies are paused.{" "}
					{canManageBilling ? (
						<>
							<Link href="/admin/billing?tab=plan" variant="prose">
								Choose a plan in Billing
							</Link>
							.
						</>
					) : (
						"Ask an owner to choose a plan in Billing."
					)}
				</>
			}
		/>
	);
}

export function HomePlanEndedNotice() {
	const local = isLocalSession();
	const runtime = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
		enabled: !local,
	});
	return !local && planHasEnded(runtime.data?.entitlement) ? (
		<PlanEndedNotice />
	) : null;
}
