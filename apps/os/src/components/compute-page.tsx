import {
	AgentUsagePeriodSchema,
	type AgentUsagePeriod,
} from "@tedix/api-contract/schemas/billing-agent-usage";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { BillingCreditUsage } from "@/components/billing-credit-usage";
import { PlanLimits } from "@/components/compute/plan-limits";
import { UsageMetrics } from "@/components/compute/usage-metrics";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { Text } from "@/components/kumo/text";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { ListSkeleton } from "@/components/list-skeleton";
import { CreditAllowanceApp } from "@/components/credit-allowance-app";
import { UsageBudgets } from "@/components/usage-budgets";
import { WeeklyUsage } from "@/components/compute/weekly-usage";
import { useOsFormattingPreferences } from "@/lib/format";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { orpcErrorCode } from "@/lib/orpc-error";
import {
	agentUsageQueryOptions,
	billingOverviewQueryOptions,
	cloudflareUsageQueryOptions,
} from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const modes = ["Cost", "Tokens"] as const;
const sections = [
	"Overview",
	"Models",
	"Projects",
	"Results",
	"Providers",
	"Limits",
] as const;
type Section = (typeof sections)[number];
type Mode = (typeof modes)[number];
type UsagePanel = "Overview" | "Details" | "Budgets";
const PERIOD_NAMES: Record<AgentUsagePeriod, string> = {
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
	"30d": "Last 30 days",
	"90d": "Last 90 days",
};

export function ComputePage({
	defaultPeriod = "7d",
	navigation,
}: {
	defaultPeriod?: AgentUsagePeriod;
	navigation?: {
		panel: UsagePanel;
		onSelect: (panel: UsagePanel, replace?: boolean) => void;
	};
}) {
	useOsFormattingPreferences();
	const [panel, setPanel] = useState<UsagePanel>("Overview");
	const context = useOsOperationalContext();
	// A verified agent session has no member permissions here; the gateway
	// checks its own billing read grant for usage. Work budgets require a member.
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const checkingAccess = context.isPending || context.isFetching;
	const permissions =
		!checkingAccess && !context.isError
			? context.data?.authority.permissions
			: undefined;
	const canReadBudgets =
		!agent && permissions?.includes("billing:read") === true;
	const canRead = agent || canReadBudgets;
	const canReviewEstimates =
		!agent &&
		context.data?.authority.role === "owner" &&
		!context.data.authority.crossTenantOverrideActive;
	const selectedPanel = navigation?.panel ?? panel;
	const activePanel =
		(selectedPanel === "Details" && !canRead) ||
		(selectedPanel === "Budgets" && !canReadBudgets)
			? "Overview"
			: selectedPanel;
	useEffect(() => {
		if (!agent && !permissions) return;
		if (activePanel === selectedPanel) return;
		if (navigation) navigation.onSelect(activePanel, true);
		else setPanel(activePanel);
	}, [activePanel, agent, navigation, permissions, selectedPanel]);
	return (
		<Tabs
			value={activePanel}
			onValueChange={(value) => {
				if (value !== "Overview" && value !== "Details" && value !== "Budgets")
					return;
				if (navigation) navigation.onSelect(value);
				else setPanel(value);
			}}
		>
			<PageShell
				title="Usage"
				description="See how many credits you’ve used and how many are left."
				actions={
					permissions?.includes("billing:manage") && (
						<Button render={<a href="/admin/billing" />} variant="secondary">
							Billing and invoices
						</Button>
					)
				}
				tabs={
					<TabsList aria-label="Usage sections" variant="line">
						<TabsTrigger value="Overview">Overview</TabsTrigger>
						{canRead && <TabsTrigger value="Details">Details</TabsTrigger>}
						{canReadBudgets && (
							<TabsTrigger value="Budgets">Budgets</TabsTrigger>
						)}
					</TabsList>
				}
			>
				<TabsContent value="Overview">
					{!agent && checkingAccess ? (
						<div role="status" aria-busy="true" aria-label="Loading usage">
							<ListSkeleton />
						</div>
					) : !agent && context.isError ? (
						<LoadError
							title="Usage is unavailable"
							error={context.error}
							onRetry={() => void context.refetch()}
						/>
					) : canRead ? (
						<OrganizationCreditSummary
							agent={agent}
							canReviewEstimates={canReviewEstimates}
							canManageBilling={
								permissions?.includes("billing:manage") === true
							}
						/>
					) : (
						<>
							<CreditAllowanceApp />
							<Text tone="secondary">
								Organization owners manage billing.{" "}
								<Link variant="prose" href="/team?tab=members&role=owner">
									See who can help
								</Link>
							</Text>
						</>
					)}
					{!agent && !checkingAccess && !context.isError && <WeeklyUsage />}
				</TabsContent>
				{activePanel === "Details" && (
					<TabsContent value="Details">
						<UsageDetails
							defaultPeriod={defaultPeriod}
							agent={agent}
							canManageRouting={
								permissions?.includes("settings:manage") === true
							}
						/>
					</TabsContent>
				)}
				{activePanel === "Budgets" && (
					<TabsContent value="Budgets">
						<UsageBudgets />
					</TabsContent>
				)}
			</PageShell>
		</Tabs>
	);
}

function OrganizationCreditSummary({
	agent,
	canManageBilling,
	canReviewEstimates,
}: {
	agent: boolean;
	canManageBilling: boolean;
	canReviewEstimates: boolean;
}) {
	const overview = useQuery({
		...billingOverviewQueryOptions(),
		staleTime: 30_000,
	});
	if (overview.isPending)
		return (
			<div role="status" aria-busy="true" aria-label="Loading credit balance">
				<ListSkeleton />
			</div>
		);
	if (overview.isError) {
		if (!agent && orpcErrorCode(overview.error) === "NOT_FOUND")
			return <CreditAllowanceApp />;
		return (
			<LoadError
				title="Credit balance could not be loaded"
				error={overview.error}
				onRetry={() => void overview.refetch()}
			/>
		);
	}
	return (
		<BillingCreditUsage
			overview={overview.data}
			onRefreshEstimates={
				canReviewEstimates ? () => void overview.refetch() : undefined
			}
			refreshingEstimates={overview.isFetching}
			onAddCredits={
				canManageBilling
					? (section) => window.location.assign(`/admin/billing?tab=${section}`)
					: undefined
			}
		/>
	);
}

export function UsageDetails({
	defaultPeriod = "7d",
	agent = false,
	canManageRouting = false,
}: {
	defaultPeriod?: AgentUsagePeriod;
	agent?: boolean;
	canManageRouting?: boolean;
}) {
	const [activeSection, setSection] = useState<Section>("Overview");
	const [mode, setMode] = useState<Mode>("Cost");
	const [period, setPeriod] = useState(defaultPeriod);
	const showPeriod = activeSection !== "Limits";
	const usage = useQuery(agentUsageQueryOptions(period));
	// Slower than the rest of the page, so only the tabs that show it ask.
	const cloudflare = useQuery({
		...cloudflareUsageQueryOptions(period),
		enabled:
			!agent && (activeSection === "Providers" || activeSection === "Limits"),
	});
	return (
		<Tabs
			value={activeSection}
			onValueChange={(value) => {
				const next = sections.find((section) => section === value);
				if (next) setSection(next);
			}}
		>
			<TabsList aria-label="Usage details sections" variant="line">
				{sections.map((value) => (
					<TabsTrigger
						key={value}
						value={value}
						className="max-sm:group-data-[variant=line]/tabs-list:h-11"
					>
						{value === "Overview" ? "Summary" : value}
					</TabsTrigger>
				))}
			</TabsList>
			{showPeriod && (
				<ListLayout
					toolbarProps={{ "aria-label": "Usage filters" }}
					filters={
						<SegmentedControl
							ariaLabel="Usage period"
							value={period}
							onValueChange={setPeriod}
							options={AgentUsagePeriodSchema.options.map((value) => ({
								value,
								label: value,
								ariaLabel: PERIOD_NAMES[value],
							}))}
						/>
					}
					toolbar={
						(activeSection === "Overview" || activeSection === "Models") && (
							<SegmentedControl
								ariaLabel="Usage metric"
								value={mode}
								onValueChange={setMode}
								options={modes.map((value) => ({ value, label: value }))}
							/>
						)
					}
				/>
			)}
			{showPeriod && (
				<Text tone="secondary">
					{PERIOD_NAMES[period]} · Costs in USD unless otherwise noted.
				</Text>
			)}
			{usage.isPending ? (
				<TabsContent value={activeSection}>
					<div role="status" aria-busy="true" aria-label="Loading usage">
						<ListSkeleton />
					</div>
				</TabsContent>
			) : usage.isError ? (
				<TabsContent value={activeSection}>
					<LoadError
						title="Usage could not be loaded"
						error={usage.error}
						onRetry={() => void usage.refetch()}
					/>
				</TabsContent>
			) : activeSection === "Limits" ? (
				<TabsContent value="Limits">
					<PlanLimits usage={usage.data} cloudflare={cloudflare} />
				</TabsContent>
			) : (
				<UsageMetrics
					key={period}
					usage={usage.data}
					cloudflare={cloudflare}
					mode={mode}
					hourly={period === "24h"}
					periodLabel={PERIOD_NAMES[period]}
					onSectionChange={setSection}
					canManageRouting={canManageRouting}
				/>
			)}
		</Tabs>
	);
}
