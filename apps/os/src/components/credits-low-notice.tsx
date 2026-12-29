import { useQuery } from "@tanstack/react-query";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { isLocalSession } from "@/lib/local-inference";
import { outOfCreditsLinks } from "@/lib/out-of-credits-links";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/**
 * Says before a message is sent that the organization has too few credits for
 * a reply. It gives no figures and stops nothing: a short new chat may still
 * fit. Shows nothing until the read has answered.
 */
export function CreditsLowNotice({
	onUseOwnPlan,
}: {
	/** Has this chat answered on the person's own computer; missing without one. */
	onUseOwnPlan?: () => void;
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
				onUseOwnPlan && (
					<Button size="sm" variant="outline" onClick={onUseOwnPlan}>
						Use my Claude plan in this chat
					</Button>
				)
			}
			description={
				<>
					A reply may not start.{" "}
					{canManage ? null : "Ask an owner or admin to add credits. "}
					<span className="inline-flex flex-wrap gap-x-3 gap-y-1">
						{outOfCreditsLinks({
							trial: credits.data.accountStatus === "trial",
							canManage,
							hasOwnPlan: onUseOwnPlan !== undefined,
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
