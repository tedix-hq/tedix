import {
	OWN_PLAN_MODELS,
	type OwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { useQuery } from "@tanstack/react-query";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { isLocalSession } from "@/lib/local-inference";
import { OWN_COMPUTER_NEEDS, OWN_PLAN_LIMITS } from "@/lib/own-computer-chat";
import { outOfCreditsLinks } from "@/lib/out-of-credits-links";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * Says before a message is sent that the organization has too few credits for
 * a reply. It gives no figures and stops nothing: a short new chat may still
 * fit. Shows nothing until the read has answered.
 */
export function CreditsLowNotice({
	ownPlans = [],
	missedFiles,
	onUseOwnPlan,
}: {
	/** The person's own plans that can answer this chat on their computer. */
	ownPlans?: readonly OwnPlanModelId[];
	/** Names the chat's files those plans can't read. */
	missedFiles?: string;
	onUseOwnPlan?: (plan: OwnPlanModelId) => void;
}) {
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const credits = useQuery({
		...myCreditsQueryOptions(),
		enabled: !isLocalSession() && context.data?.panelAccess?.myCredits === true,
		staleTime: 30_000,
		retry: false,
	});
	if (!credits.data?.organizationTooLow) return null;
	const canManage =
		authority?.permissions.includes("billing:manage") === true &&
		(authority.role === "owner" ||
			authority.role === "admin" ||
			authority.permissions.includes("platform:admin"));
	return (
		<Alert
			variant="warning"
			role="status"
			data-credits-low
			title="Your organization is low on Tedix credits"
			action={
				ownPlans.length > 0 && (
					<div className="flex flex-wrap gap-2">
						{ownPlans.map((plan) => (
							<Button
								key={plan}
								size="sm"
								variant="outline"
								onClick={() => onUseOwnPlan?.(plan)}
							>
								{`Use my ${OWN_PLAN_MODELS[plan].plan} plan in this chat`}
							</Button>
						))}
					</div>
				)
			}
			description={
				<>
					A reply may not start.{" "}
					{ownPlans.length > 0
						? `To use your own plan: ${OWN_COMPUTER_NEEDS} ${OWN_PLAN_LIMITS} ${missedFiles ? `${missedFiles} ` : ""}`
						: null}
					{canManage ? null : "Ask an owner or admin to add credits. "}
					<span className="inline-flex flex-wrap gap-x-3 gap-y-1">
						{outOfCreditsLinks({
							trial: credits.data.accountStatus === "trial",
							canManage,
							hasOwnPlan: ownPlans.length > 0,
						}).map(({ label, href }) => (
							<Link key={href} href={href} variant="prose">
								{label}
							</Link>
						))}
					</span>
				</>
			}
		/>
	);
}
