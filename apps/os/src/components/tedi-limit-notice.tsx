import { useQuery } from "@tanstack/react-query";
import { Alert } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { formatCount } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
import {
	runtimeEntitlementsQueryOptions,
	tediRosterQueryOptions,
} from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export function useTediLimit(canCreate: boolean) {
	const enabled = canCreate && !isLocalSession();
	const runtime = useQuery({ ...runtimeEntitlementsQueryOptions(), enabled });
	const plan = runtime.data?.entitlement;
	const maxTedis = plan?.active ? plan.maxTedis : undefined;
	// Only the unfiltered total matches the server's creation guard.
	const roster = useQuery({ ...tediRosterQueryOptions(1), enabled });
	const total = roster.data?.pagination.total;

	return {
		pending:
			enabled &&
			(runtime.isPending ||
				(maxTedis !== undefined && maxTedis > 0 && roster.isPending)),
		limit:
			enabled &&
			plan &&
			maxTedis !== undefined &&
			(maxTedis === 0 || (total !== undefined && total >= maxTedis))
				? {
						planName: plan.planName,
						trial: plan.status === "trial",
						maxTedis,
					}
				: undefined,
	};
}

export function TediLimitNotice({
	planName,
	trial,
	maxTedis,
	onTeamPage = false,
}: {
	planName: string;
	/** Billing calls this organization a trial, so the notice does too. */
	trial: boolean;
	maxTedis: number;
	/** The tedis to retire are listed on this page. */
	onTeamPage?: boolean;
}) {
	const context = useOsOperationalContext();
	const permissions = context.data?.authority.permissions ?? [];
	const canManageBilling = permissions.includes("billing:manage");
	const canRetire = maxTedis > 0 && permissions.includes("tedis:delete");
	return (
		<Alert
			variant="info"
			role="status"
			title={
				maxTedis > 0
					? `You’re using every tedi in your ${trial ? "trial" : "plan"}`
					: `Your ${trial ? "trial" : "plan"} doesn’t include tedis`
			}
			description={
				<>
					Your {trial ? "trial" : `${planName} plan`} includes{" "}
					{formatCount(maxTedis)} {maxTedis === 1 ? "tedi" : "tedis"}.{" "}
					{canRetire &&
						`To add another, retire one ${onTeamPage ? "below" : "in Team"} or ${trial ? "choose a" : "change your"} plan. `}
					{canManageBilling ? (
						<>
							<Link href="/admin/billing?tab=plan" variant="prose">
								Compare plans in Billing
							</Link>
							.
						</>
					) : (
						"Ask an owner about changing the plan."
					)}
				</>
			}
		/>
	);
}
