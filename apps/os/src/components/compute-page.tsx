import {
	AgentUsagePeriodSchema,
	type AgentUsagePeriod,
} from "@tedix/api-contract/schemas/billing-agent-usage";
import { useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { PlanLimits } from "@/components/compute/plan-limits";
import { UsageMetrics } from "@/components/compute/usage-metrics";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { ListSkeleton } from "@/components/list-skeleton";
import { RestrictedNotice } from "@/components/restricted-notice";
import { UsageBudgets } from "@/components/usage-budgets";
import { useOsFormattingPreferences } from "@/lib/format";
import { OsIdentityContext } from "@/lib/os-identity-context";
import {
	agentUsageQueryOptions,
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
	"Budgets",
] as const;
type Section = (typeof sections)[number];
type Mode = (typeof modes)[number];
const PERIOD_NAMES: Record<AgentUsagePeriod, string> = {
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
	"30d": "Last 30 days",
	"90d": "Last 90 days",
};

export function ComputePage({
	defaultPeriod = "7d",
}: {
	defaultPeriod?: AgentUsagePeriod;
}) {
	useOsFormattingPreferences();
	const [section, setSection] = useState<Section>("Overview");
	const [mode, setMode] = useState<Mode>("Cost");
	const [period, setPeriod] = useState(defaultPeriod);
	const context = useOsOperationalContext();
	const permissions = context.data?.authority.permissions ?? [];
	// A verified agent session has no member permissions here; the gateway
	// checks its own billing read grant instead.
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	const canRead = agent || permissions.includes("billing:read");
	const usageSections = canRead ? sections : (["Overview", "Budgets"] as const);
	const activeSection = canRead || section === "Budgets" ? section : "Overview";
	const showPeriod =
		canRead && activeSection !== "Limits" && activeSection !== "Budgets";
	const usage = useQuery({
		...agentUsageQueryOptions(period),
		enabled: canRead && activeSection !== "Budgets",
	});
	// Slower than the rest of the page, so only the tabs that show it ask.
	const cloudflare = useQuery({
		...cloudflareUsageQueryOptions(period),
		enabled:
			canRead &&
			!agent &&
			(activeSection === "Providers" || activeSection === "Limits"),
	});
	return (
		<Tabs
			value={activeSection}
			onValueChange={(value) => setSection(value as Section)}
		>
			<PageShell
				title="Usage"
				description="Tedix-managed runs, estimated costs and shared account usage."
				actions={
					permissions.includes("billing:manage") && (
						<Button
							render={<a href="/admin/billing" />}
							size="sm"
							variant="secondary"
						>
							Billing and invoices
						</Button>
					)
				}
				tabs={
					<TabsList
						aria-label="Usage sections"
						variant="line"
						className="max-sm:flex-wrap max-sm:data-[variant=line]:h-auto max-sm:[&>[data-rendered]]:hidden"
					>
						{usageSections.map((value) => (
							<TabsTrigger
								key={value}
								value={value}
								className="max-sm:group-data-[variant=line]/tabs-list:h-11 max-sm:aria-selected:bg-kumo-tint"
							>
								{value}
							</TabsTrigger>
						))}
					</TabsList>
				}
			>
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
				<TabsContent value="Budgets">
					<UsageBudgets />
				</TabsContent>
				{activeSection === "Budgets" ? null : !agent && context.isPending ? (
					<TabsContent value={activeSection}>
						<div role="status" aria-busy="true" aria-label="Loading usage">
							<ListSkeleton />
						</div>
					</TabsContent>
				) : !agent && context.isError ? (
					<TabsContent value={activeSection}>
						<LoadError
							title="Usage is unavailable"
							error={context.error}
							onRetry={() => void context.refetch()}
						/>
					</TabsContent>
				) : !canRead ? (
					<TabsContent value="Overview">
						<RestrictedNotice
							title="You don’t have access to usage"
							description="Ask an organization owner for help."
						/>
					</TabsContent>
				) : usage.isPending ? (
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
						onSectionChange={setSection}
						canManageRouting={permissions.includes("settings:manage")}
					/>
				)}
			</PageShell>
		</Tabs>
	);
}
