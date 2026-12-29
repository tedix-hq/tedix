import { CaretRight } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { missingPermissions } from "@/components/account-list-model";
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
import { connectionsOverviewQueryOptions } from "@/lib/query-options/connections";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type OverviewStatus = {
	label: string;
	variant: BadgeVariant;
	detail: string;
};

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
		...connectionsOverviewQueryOptions({
			scope: "organization",
			q: "",
			status: "all",
			limit: 100,
			offset: 0,
		}),
		enabled: canReadConnections,
	});
	const billing = useQuery({
		...billingOverviewQueryOptions(),
		enabled: canReadBilling,
	});
	const missingCredentials =
		connections.data?.rows.filter(
			(row) =>
				row.refusedAt ||
				row.accountState === "missing" ||
				row.accountState === "expired",
		).length ?? 0;
	const limitedAccounts =
		connections.data?.rows.filter(
			(row) =>
				!row.refusedAt &&
				row.accountState === "present" &&
				missingPermissions(row).length > 0,
		).length ?? 0;
	const partialConnections =
		connections.data?.hasMore ||
		!connections.data?.verificationComplete ||
		!connections.data?.referencesComplete ||
		connections.data.rows.some((row) =>
			["restricted", "unknown"].includes(row.accountState),
		);
	const connectionsStatus: OverviewStatus | null = !connections.data
		? null
		: missingCredentials + limitedAccounts > 0
			? {
					label: "Needs attention",
					variant: "warning",
					detail: [
						missingCredentials > 0 &&
							`${missingCredentials} of ${connections.data.rows.length} accounts need to be connected again.`,
						limitedAccounts > 0 &&
							`${limitedAccounts} of ${connections.data.rows.length} accounts ${limitedAccounts === 1 ? "is" : "are"} missing permissions.`,
						partialConnections && "Some accounts were not checked.",
					]
						.filter(Boolean)
						.join(" "),
				}
			: partialConnections
				? {
						label: "Not fully checked",
						variant: "secondary",
						detail: "Some accounts still need to be checked.",
					}
				: connections.data.rows.length === 0
					? {
							label: "No accounts",
							variant: "outline",
							detail: "No accounts are connected to this organization.",
						}
					: {
							label: "All signed in",
							variant: "outline",
							detail: "Connected accounts are ready to use.",
						};
	const plan = billing.data?.plan.name;
	const billingStatus: OverviewStatus | null = !billing.data
		? null
		: billing.data.admission.available
			? {
					label: "Available",
					variant: "success",
					detail: `${plan} plan · Tedix credits are available.`,
				}
			: {
					label: "Action needed",
					variant: "warning",
					detail:
						billing.data.admission.blockingReason === "billing_period_inactive"
							? `${plan} plan · Billing period ended.`
							: billing.data.admission.blockingReason ===
								  "monthly_credit_limit_reached"
								? `${plan} plan · Monthly credit limit reached.`
								: `${plan} plan · AI is unavailable.`,
				};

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
