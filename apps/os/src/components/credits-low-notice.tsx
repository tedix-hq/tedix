import {
	OWN_PLAN_MODELS,
	type OwnPlanModelId,
} from "@tedix/api-contract/schemas/runner-chat-turn";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	PopoverContent,
	PopoverRoot,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/kumo/popover";
import { isLocalSession } from "@/lib/local-inference";
import { OWN_COMPUTER_NEEDS, OWN_PLAN_LIMITS } from "@/lib/own-computer-chat";
import { outOfCreditsLinks } from "@/lib/out-of-credits-links";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { whenIdle } from "@/lib/when-idle";

/**
 * Shows credit recovery guidance without disclosing the balance or blocking a send.
 */
export function CreditsLowNotice({
	ownPlans = [],
	missedFiles,
	onUseOwnPlan,
	afterMessages,
	forTask = false,
}: {
	/** The person's own plans that can answer this chat on their computer. */
	ownPlans?: readonly OwnPlanModelId[];
	/** Names the chat's files those plans can't read. */
	missedFiles?: string;
	onUseOwnPlan?: (plan: OwnPlanModelId) => void;
	/** Existing chats use the compact notice, once their transcript is shown. */
	afterMessages?: boolean;
	/** Show guidance for a task assigned to a cloud tedi. */
	forTask?: boolean;
}) {
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const credits = useQuery({
		...myCreditsQueryOptions(),
		enabled: !isLocalSession() && context.data?.panelAccess?.myCredits === true,
		staleTime: 30_000,
		retry: false,
	});
	const low = credits.data?.organizationTooLow === true;
	const exhausted =
		!forTask && credits.data?.organizationCreditsExhausted === true;
	const [revealed, setRevealed] = useState(false);
	useEffect(() => {
		if (!afterMessages || !low) {
			setRevealed(false);
			return;
		}
		return whenIdle(() => setRevealed(true));
	}, [afterMessages, low]);
	if (!low || (afterMessages !== undefined && (!afterMessages || !revealed)))
		return null;
	const canManage =
		authority?.permissions.includes("billing:manage") === true &&
		(authority.role === "owner" ||
			authority.role === "admin" ||
			authority.permissions.includes("platform:admin"));
	const label = exhausted ? "No Tedix credits left" : "Low on Tedix credits";
	const details = (
		<Alert
			variant="warning"
			role={afterMessages ? undefined : "status"}
			data-credits-low={afterMessages ? undefined : true}
			title={exhausted ? label : "Your organization is low on Tedix credits"}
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
					{forTask
						? "The tedi may not be able to start this task."
						: exhausted
							? "Tedix-funded replies need more credits before they can start."
							: "A reply may not start."}{" "}
					{ownPlans.length > 0
						? `To use your own plan: ${OWN_COMPUTER_NEEDS} ${OWN_PLAN_LIMITS} ${missedFiles ? `${missedFiles} ` : ""}`
						: null}
					{canManage ? null : "Ask an organization owner to add credits. "}
					<span className="inline-flex flex-wrap gap-x-3 gap-y-1">
						{outOfCreditsLinks({
							trial: credits.data?.accountStatus === "trial",
							canManage,
							forTask,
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
	if (!afterMessages) return details;
	return (
		<div className="min-w-0" data-credits-low>
			<PopoverRoot>
				<PopoverTrigger
					render={<Button size="xs" variant="ghost" />}
					className="max-w-full text-kumo-warning"
				>
					<span className="truncate">{label}</span>
				</PopoverTrigger>
				<PopoverContent align="start" side="top" className="p-0">
					<PopoverTitle className="sr-only">{label}</PopoverTitle>
					{details}
				</PopoverContent>
			</PopoverRoot>
		</div>
	);
}
