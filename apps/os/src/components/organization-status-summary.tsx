import { CaretRight } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { monthlyAllowanceCredits } from "@tedix/api-contract/utils/credit-pricing";
import { summarizeAccounts } from "@/components/connections-status-summary";
import {
	creditsLeft,
	creditsPaused,
	creditsTooLowForReply,
} from "@/lib/billing-credits";
import { formatCount, formatCredits } from "@/lib/format";
import { AdminAutomationInventory } from "@/components/admin-automation-inventory";
import { canAccessAdminSection } from "@/components/admin-layout";
import { AdminScheduleHealth } from "@/components/admin-schedule-health";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { SettingsRows } from "@/components/kumo/settings-row";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
} from "@/lib/query-options/connections";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type OverviewStatus = {
	label: string;
	variant: BadgeVariant;
	detail: string;
};

function creditStatus({
	account,
	plan,
	credits,
	admission,
}: BillingOverview): OverviewStatus {
	const left = creditsLeft(credits);
	const allowance = monthlyAllowanceCredits(credits);
	const detail = [
		`${plan.name} plan`,
		allowance
			? `${formatCount(credits.usedCredits)} of ${formatCredits(allowance)} used`
			: `${formatCredits(credits.usedCredits)} used`,
		`${formatCredits(left.plan)} left from ${account.status === "trial" ? "trial" : "plan"}`,
		left.packs > 0 && `${formatCredits(left.packs)} in packs`,
		credits.setAsideCredits > 0 &&
			`${formatCredits(credits.setAsideCredits)} set aside`,
		credits.payAsYouGo.enabled && "Pay-as-you-go enabled",
	]
		.filter(Boolean)
		.join(" · ");
	if (admission.blockingReason === "billing_period_inactive")
		return { label: "Billing period ended", variant: "warning", detail };
	if (creditsPaused(credits))
		return { label: "No credits left", variant: "warning", detail };
	if (creditsTooLowForReply(credits))
		return {
			label: "Too few credits to start a reply",
			variant: "warning",
			detail,
		};
	return { label: "Credit balance", variant: "outline", detail };
}

function StatusRow({
	to,
	title,
	status,
}: {
	to?: string;
	title: string;
	status: OverviewStatus;
}) {
	const className =
		"flex w-full min-w-0 items-center gap-3! rounded-none! px-4 py-3 max-sm:flex-col max-sm:items-start max-sm:gap-2!";
	const content = (
		<>
			<div className="min-w-0 flex-1">
				<Text weight="medium">{title}</Text>
				<Text
					role="label"
					tone="secondary"
					className="mt-1 break-words"
					data-row-description
				>
					{status.detail}
				</Text>
			</div>
			<Badge variant={status.variant} className="shrink-0">
				{status.label}
			</Badge>
		</>
	);
	if (!to) return <div className={className}>{content}</div>;
	return (
		<Link variant="collection" className={className} href={to}>
			{content}
			<CaretRight
				className="shrink-0 text-kumo-subtle max-sm:hidden"
				size={14}
			/>
		</Link>
	);
}

/**
 * What needs attention in the organization, at the top of Organization
 * overview: connected accounts and credits, with links for admins. Rows the
 * caller cannot read are left out; platform admins also see maintenance
 * health and the automation inventory.
 */
export function OrganizationStatusSummary() {
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const canOpenAdmin = authority && canAccessAdminSection(authority);
	const can = (permission: "apps:read" | "billing:read") =>
		authority?.permissions.includes(permission) ||
		authority?.machineScopes.includes(permission) ||
		false;
	const canReadConnections = can("apps:read");
	const canReadBilling = can("billing:read");
	const connections = useQuery({
		...connectionsOverviewQueryOptions(connectionsPageInput("organization")),
		enabled: canReadConnections,
	});
	const billing = useQuery({
		...billingOverviewQueryOptions(),
		enabled: canReadBilling,
	});
	let connectionsStatus: OverviewStatus | null = null;
	if (connections.data) {
		const { total, attention, title, uncheckedNote } = summarizeAccounts(
			connections.data.rows,
		);
		const partial =
			uncheckedNote ||
			connections.data.hasMore ||
			!connections.data.verificationComplete ||
			!connections.data.referencesComplete;
		connectionsStatus = {
			label: attention.length
				? "Needs attention"
				: partial
					? "Not fully checked"
					: total
						? "All signed in"
						: "No accounts",
			variant: attention.length ? "warning" : partial ? "secondary" : "outline",
			detail: total
				? `${title}.${uncheckedNote}`
				: "No accounts are connected to this organization.",
		};
	}
	const billingStatus = billing.data ? creditStatus(billing.data) : null;

	const rows = [
		...(canReadConnections
			? [
					{
						title: "Connected accounts",
						to: "/admin/connections",
						status: connectionsStatus,
						query: connections,
						needsAttention:
							connectionsStatus?.variant === "warning" || connections.isError,
					},
				]
			: []),
		...(canReadBilling
			? [
					{
						title: "Plan and credits",
						to: "/admin/billing",
						status: billingStatus,
						query: billing,
						needsAttention:
							billingStatus?.variant === "warning" || billing.isError,
					},
				]
			: []),
	].sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention));

	return (
		<>
			{rows.length > 0 ? (
				<SettingsSection
					heading="Status"
					description="What needs attention in this organization."
					aria-label="Status"
				>
					<SettingsRows className="overflow-hidden">
						<Collection appearance="inline" aria-label="Status">
							{rows.map(({ title, to, status, query }) => (
								<li key={to}>
									<ListState
										query={query}
										label={title.toLowerCase()}
										rows={1}
										isEmpty={false}
										empty={null}
									>
										{status ? (
											<StatusRow
												title={title}
												to={canOpenAdmin ? to : undefined}
												status={status}
											/>
										) : null}
									</ListState>
								</li>
							))}
						</Collection>
					</SettingsRows>
				</SettingsSection>
			) : null}
			{authority?.permissions.includes("platform:admin") ? (
				<>
					<AdminScheduleHealth />
					<AdminAutomationInventory />
				</>
			) : null}
		</>
	);
}
