import { CaretRight } from "@phosphor-icons/react";
import { Link } from "@/components/kumo/link";
import { useQuery } from "@tanstack/react-query";
import { AdminAutomationInventory } from "@/components/admin-automation-inventory";
import { AdminScheduleHealth } from "@/components/admin-schedule-health";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Collection, PageSection, SectionTitle } from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { ListState } from "@/components/list-state";
import { billingOverviewQueryOptions } from "@/lib/query-options/billing";
import { connectionsOverviewQueryOptions } from "@/lib/query-options/connections";
import { ADMIN_OVERVIEW_LABEL } from "@/lib/os-navigation";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type OverviewStatus = {
	label: string;
	variant: BadgeVariant;
	detail: string;
};

function AdminStatusRow({
	to,
	title,
	status,
}: {
	to: string;
	title: string;
	status: OverviewStatus;
}) {
	return (
		<Link
			variant="collection"
			className="flex w-full min-w-0 gap-3! px-4 py-3 max-sm:flex-col max-sm:items-start max-sm:gap-2!"
			href={to}
		>
			<div className="min-w-0 flex-1">
				<Text weight="medium">{title}</Text>
				<Text
					role="label"
					tone="secondary"
					className="mt-1 max-sm:max-w-[18rem] break-words"
					data-row-description
				>
					{status.detail}
				</Text>
			</div>
			<Badge variant={status.variant} className="shrink-0">
				{status.label}
			</Badge>
			<CaretRight
				className="shrink-0 text-kumo-subtle max-sm:hidden"
				size={14}
			/>
		</Link>
	);
}

export function AdminPage() {
	const context = useOsOperationalContext();
	const authority = context.data?.authority;
	const canReadConnections =
		authority?.permissions.includes("apps:read") ||
		authority?.machineScopes.includes("apps:read") ||
		false;
	const canReadBilling =
		authority?.permissions.includes("billing:read") ||
		authority?.machineScopes.includes("billing:read") ||
		false;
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
			(row) => row.accountState === "missing" || row.accountState === "expired",
		).length ?? 0;
	const partialConnections =
		connections.data?.hasMore ||
		!connections.data?.verificationComplete ||
		!connections.data?.referencesComplete ||
		connections.data.rows.some((row) =>
			["restricted", "unknown"].includes(row.accountState),
		);
	const connectionsStatus: OverviewStatus | null = !canReadConnections
		? {
				label: "No access",
				variant: "outline",
				detail:
					"You don't have access to the organization's connected accounts.",
			}
		: !connections.data
			? null
			: missingCredentials > 0
				? {
						label: "Needs attention",
						variant: "warning",
						detail: `${missingCredentials} of ${connections.data.rows.length} accounts need to be connected again.${partialConnections ? " Some accounts were not checked." : ""}`,
					}
				: partialConnections
					? {
							label: "Not fully checked",
							variant: "secondary",
							detail:
								"Open Connected accounts to see which accounts still need to be checked.",
						}
					: connections.data.rows.length === 0
						? {
								label: "No accounts",
								variant: "outline",
								detail: "Open Connected accounts to connect an account.",
							}
						: {
								label: "All signed in",
								variant: "outline",
								detail: "Connected accounts are ready to use.",
							};
	const plan = billing.data?.plan.name;
	const billingStatus: OverviewStatus | null = !canReadBilling
		? {
				label: "No access",
				variant: "outline",
				detail: "You don't have access to billing.",
			}
		: !billing.data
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
						detail: `${plan} plan · No Tedix credits left this month.`,
					};

	const settings = [
		{
			title: "Connected accounts",
			to: "/admin/connections",
			status: connectionsStatus,
			query: canReadConnections ? connections : undefined,
			needsAttention:
				canReadConnections &&
				(connectionsStatus?.variant === "warning" || connections.isError),
		},
		{
			title: "Plan and credits",
			to: "/admin/billing",
			status: billingStatus,
			query: canReadBilling ? billing : undefined,
			needsAttention:
				canReadBilling &&
				(billingStatus?.variant === "warning" || billing.isError),
		},
	].sort((a, b) => Number(b.needsAttention) - Number(a.needsAttention));
	const isPlatformAdmin = authority?.permissions.includes("platform:admin");

	return (
		<PageShell
			width="lg"
			title={ADMIN_OVERVIEW_LABEL}
			description="Check what needs attention in your organization."
		>
			<PageSection>
				<SectionTitle>At a glance</SectionTitle>
				<ListState
					query={context}
					label="organization details"
					isEmpty={false}
					empty={null}
				>
					{context.data ? (
						<Collection aria-label="At a glance">
							{settings.map(({ title, to, status, query }) => {
								const row = status ? (
									<AdminStatusRow title={title} to={to} status={status} />
								) : null;
								return (
									<li key={to}>
										{query ? (
											<ListState
												query={query}
												label={title.toLowerCase()}
												rows={1}
												isEmpty={false}
												empty={null}
											>
												{row}
											</ListState>
										) : (
											row
										)}
									</li>
								);
							})}
							<li>
								<AdminStatusRow
									title="Organization"
									to="/admin/organization"
									status={{
										label: "Active",
										variant: "outline",
										detail: authority?.role
											? `${context.data.organization.name} · Your role: ${authority.role}`
											: context.data.organization.name,
									}}
								/>
							</li>
						</Collection>
					) : null}
				</ListState>
			</PageSection>
			{isPlatformAdmin ? (
				<>
					<AdminScheduleHealth />
					<AdminAutomationInventory />
				</>
			) : null}
		</PageShell>
	);
}
