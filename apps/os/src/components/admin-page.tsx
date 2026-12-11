import { CaretRight } from "@phosphor-icons/react";
import { Link } from "@/components/kumo/link";
import { useQuery } from "@tanstack/react-query";
import { AdminAutomationInventory } from "@/components/admin-automation-inventory";
import { AdminScheduleHealth } from "@/components/admin-schedule-health";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import {
	Collection,
	PageSection,
	SectionHeader,
	SectionTitle,
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
	SectionDescription,
	SectionHeading,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	billingOverviewQueryOptions,
	connectionsOverviewQueryOptions,
} from "@/lib/os-query-options";
import { allowanceUsage } from "@/lib/billing-credits";
import { ADMIN_OVERVIEW_LABEL } from "@/lib/os-navigation";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type OverviewStatus = {
	label: string;
	variant: BadgeVariant;
	detail: string;
};

export function AdminStatusRow({
	to,
	title,
	status,
}: {
	to: string;
	title: string;
	status: OverviewStatus;
}) {
	return (
		<li>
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
		</li>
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
	const organizationStatus: OverviewStatus = context.isPending
		? {
				label: "Loading",
				variant: "secondary",
				detail: "Loading organization details…",
			}
		: context.isError || !context.data
			? {
					label: "Unavailable",
					variant: "warning",
					detail: "Organization details could not be loaded.",
				}
			: {
					label: "Active",
					variant: "outline",
					detail: authority?.role
						? `${context.data.organization.name} · Your role: ${authority.role}`
						: context.data.organization.name,
				};
	const missingCredentials =
		connections.data?.rows.filter(
			(row) => row.accountState === "missing" || row.accountState === "expired",
		).length ?? 0;
	const unknownCredentials =
		connections.data?.rows.filter((row) =>
			["restricted", "unknown"].includes(row.accountState),
		).length ?? 0;
	const partialConnections =
		connections.data?.hasMore ||
		!connections.data?.verificationComplete ||
		!connections.data?.referencesComplete ||
		unknownCredentials > 0;
	const connectionsStatus: OverviewStatus = context.isPending
		? {
				label: "Loading",
				variant: "secondary",
				detail: "Waiting for organization access…",
			}
		: context.isError || !context.data
			? {
					label: "Unknown",
					variant: "secondary",
					detail: "Organization details are needed first.",
				}
			: !canReadConnections
				? {
						label: "No access",
						variant: "outline",
						detail:
							"You don't have access to the organization's connected accounts.",
					}
				: connections.isPending
					? {
							label: "Loading",
							variant: "secondary",
							detail: "Checking connected accounts…",
						}
					: connections.isError || !connections.data
						? {
								label: "Unavailable",
								variant: "warning",
								detail: "Connected accounts could not be loaded.",
							}
						: missingCredentials > 0
							? {
									label: "Needs attention",
									variant: "warning",
									detail: `${missingCredentials} of ${connections.data.rows.length} accounts need to be connected again${partialConnections ? "; some accounts were not checked" : ""}.`,
								}
							: partialConnections
								? {
										label: "Not fully checked",
										variant: "secondary",
										detail: "Some accounts could not be checked yet.",
									}
								: connections.data.rows.length === 0
									? {
											label: "No accounts",
											variant: "outline",
											detail:
												"No accounts are connected to this organization yet.",
										}
									: {
											label: "All signed in",
											variant: "outline",
											detail: `All ${connections.data.rows.length} connected accounts are signed in.`,
										};
	const billingStatus: OverviewStatus = context.isPending
		? {
				label: "Loading",
				variant: "secondary",
				detail: "Waiting for billing access…",
			}
		: context.isError || !context.data
			? {
					label: "Unknown",
					variant: "secondary",
					detail: "Organization details are needed first.",
				}
			: !canReadBilling
				? {
						label: "No access",
						variant: "outline",
						detail: "You don't have access to billing.",
					}
				: billing.isPending
					? {
							label: "Loading",
							variant: "secondary",
							detail: "Checking plan and Tedix credits…",
						}
					: billing.isError || !billing.data
						? {
								label: "Unavailable",
								variant: "warning",
								detail: "Plan and credits could not be read.",
							}
						: billing.data.admission.available
							? {
									label: "Available",
									variant: "success",
									detail: `${billing.data.plan.name} plan · ${allowanceUsage(billing.data.credits).label} of this month's credits used.`,
								}
							: {
									label: "Action needed",
									variant: "warning",
									detail: `${billing.data.plan.name} plan · No Tedix credits left this month.`,
								};

	return (
		<Page width="xl">
			<PageHeader>
				<PageHeading>
					<PageTitle>{ADMIN_OVERVIEW_LABEL}</PageTitle>
					<PageDescription>
						Check that your organization, connected accounts and plan are ready.
						Use the menu to change a setting.
					</PageDescription>
				</PageHeading>
			</PageHeader>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>At a glance</SectionTitle>
						<SectionDescription>
							Check your organization, connected accounts and plan.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				<Collection aria-label="At a glance">
					{[
						{
							title: "Organization",
							to: "/admin/organization",
							status: organizationStatus,
						},
						{
							title: "Connected accounts",
							to: "/admin/connections",
							status: connectionsStatus,
						},
						{
							title: "Plan and credits",
							to: "/admin/billing",
							status: billingStatus,
						},
					].map((item) => (
						<AdminStatusRow key={item.to} {...item} />
					))}
				</Collection>
			</PageSection>
			{authority?.permissions.includes("platform:admin") ? (
				<AdminAutomationInventory />
			) : null}
			{authority?.permissions.includes("platform:admin") ? (
				<AdminScheduleHealth />
			) : null}
		</Page>
	);
}
