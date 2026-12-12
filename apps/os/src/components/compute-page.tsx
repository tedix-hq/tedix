import { formatDateTime } from "@/lib/time";
import {
	AgentUsagePeriodSchema,
	type AgentUsage,
	type AgentUsagePeriod,
} from "@tedix/api-contract/schemas/billing";
import { agentHarnessName } from "@tedix/api-contract/utils/agent-harness-name";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { useQuery } from "@tanstack/react-query";
import { useContext, useState, type ReactNode } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { DataTable, RowActionsMenu } from "@/components/kumo/data-table";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { ChartPalette } from "@/components/kumo/event-chart";
import { LayerCard, LayerCardPrimary } from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { ListEmpty } from "@/components/list-state";
import { ListSkeleton } from "@/components/list-skeleton";
import { RestrictedNotice } from "@/components/restricted-notice";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { UsageBudgets } from "@/components/usage-budgets";
import { useTheme } from "@/hooks/use-theme";
import {
	formatCount,
	formatUsd,
	formatUsdMicros,
	formatPercent,
	formatPercentPoints,
	formatCompact,
	useOsFormattingPreferences,
} from "@/lib/format";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { osQuery } from "@/lib/os-query-options";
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
const providerName = agentHarnessName;
const creditsName = "Tedix credits";
const cloudflareName = "Cloudflare";
const plans = [
	["Codex", "codex"],
	["Claude Max", "claude-code", "claude"],
	["Antigravity", "antigravity"],
	["OpenCode", "opencode"],
	["Devin", "devin"],
	["Azure credits", "azure-openai", "azure"],
	["Google credits", "google", "vertex-ai"],
	["Cloudflare credits", "cloudflare", "workers-ai"],
	[creditsName, "tedix-credits"],
];
function totals(groups: AgentUsage["groups"]) {
	let runs = 0;
	let priced = 0;
	let cost = 0;
	let input = 0;
	let output = 0;
	let cached = 0;
	let pricedTokens = 0;
	let pricedTokensKnown = true;
	let cacheEligibleInput = 0;
	let measured = false;
	for (const row of groups) {
		runs += row.runs;
		if (row.costUsd !== null) {
			priced += row.runs;
			cost += row.costUsd;
			pricedTokensKnown &&= row.input !== null && row.output !== null;
			pricedTokens += (row.input ?? 0) + (row.output ?? 0);
		}
		measured ||= row.input !== null || row.output !== null;
		input += row.input ?? 0;
		output += row.output ?? 0;
		cached += row.cached ?? 0;
		cacheEligibleInput += row.cacheEligibleInput ?? 0;
	}
	return {
		runs,
		priced,
		input,
		output,
		cached,
		cost: priced ? cost : null,
		costPerMillion:
			pricedTokensKnown && pricedTokens > 0
				? (cost * 1_000_000) / pricedTokens
				: null,
		tokens: measured ? input + output : null,
		cachedShare: cacheEligibleInput > 0 ? cached / cacheEligibleInput : null,
	};
}

const MODEL_NOT_REPORTED = "Model not reported";

function groupBy<Key, Row>(rows: readonly Row[], keyOf: (row: Row) => Key) {
	const groups = new Map<Key, Row[]>();
	for (const row of rows) {
		const key = keyOf(row);
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}
	return groups;
}

function byModel(groups: AgentUsage["groups"]) {
	const models = groupBy(groups, (row) => row.model);
	return Array.from(models, ([model, rows]) => ({
		model,
		rows,
		...totals(rows),
	}));
}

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
		...osQuery.billing.getAgentUsage.queryOptions({ input: { period } }),
		enabled: canRead && activeSection !== "Budgets",
	});
	return (
		<Tabs
			value={activeSection}
			onValueChange={(value) => setSection(value as Section)}
		>
			<PageShell
				title="Usage"
				description="What your agents used and what it cost, by model and provider."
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
					<TabsList aria-label="Usage sections" variant="line">
						{usageSections.map((value) => (
							<TabsTrigger key={value} value={value}>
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
						<PlanLimits usage={usage.data} />
					</TabsContent>
				) : (
					<UsageMetrics
						key={period}
						usage={usage.data}
						mode={mode}
						hourly={period === "24h"}
						canManageRouting={permissions.includes("settings:manage")}
					/>
				)}
			</PageShell>
		</Tabs>
	);
}

function UsageMetrics({
	usage,
	mode,
	hourly,
	canManageRouting,
}: {
	usage: AgentUsage;
	mode: "Cost" | "Tokens";
	hourly: boolean;
	canManageRouting: boolean;
}) {
	const [detail, setDetail] = useState<
		{ model: string | null } | "unpriced" | null
	>(null);
	const [showDetail, setShowDetail] = useState(false);
	function openDetail(value: NonNullable<typeof detail>) {
		setDetail(value);
		setShowDetail(true);
	}
	const { theme } = useTheme();
	const summary = totals(usage.groups);
	const showCost = mode === "Cost";
	const cloudflare = showCost ? usage.cloudflare : undefined;
	const incompleteCloudflareDays = new Set(cloudflare?.incompleteDays);
	const chartHourly =
		hourly && !cloudflare?.rows.length && incompleteCloudflareDays.size === 0;
	const bucketKey = (bucket: string) => bucket.slice(0, chartHourly ? 13 : 10);
	const models = byModel(usage.groups).sort(
		(a, b) =>
			(showCost
				? (b.cost ?? -1) - (a.cost ?? -1)
				: (b.tokens ?? -1) - (a.tokens ?? -1)) ||
			(a.model ?? "").localeCompare(b.model ?? ""),
	);
	const model =
		detail && detail !== "unpriced"
			? models.find((item) => item.model === detail.model)
			: undefined;
	const creditCount = usage.credits.reduce((sum, row) => sum + row.credits, 0);
	const usdPerCredit = usage.creditFx
		? (CREDIT_VALUE_EUR_MICROS * usage.creditFx.microUsdPerEur) / 1e12
		: null;
	const creditCost =
		usdPerCredit === null || creditCount === 0
			? null
			: creditCount * usdPerCredit;
	const totalCost =
		summary.cost === null && creditCost === null
			? null
			: (summary.cost ?? 0) + (creditCost ?? 0);
	const series = Array.from(
		new Set([
			...usage.groups.map((row) => providerName(row.harness)),
			...(showCost && creditCost !== null ? [creditsName] : []),
			...(cloudflare?.rows.length ? [cloudflareName] : []),
		]),
	).sort();
	const colors = new Map(
		series.map((name, index) => [
			name,
			ChartPalette.categorical(index, theme === "dark"),
		]),
	);
	const buckets = new Map<string, Map<string, number>>();
	const step = chartHourly ? 3_600_000 : 86_400_000;
	for (
		let ms = Math.floor(Date.parse(usage.from) / step) * step;
		ms < Date.parse(usage.to);
		ms += step
	) {
		buckets.set(bucketKey(new Date(ms).toISOString()), new Map());
	}
	for (const row of usage.groups) {
		const bucket = buckets.get(bucketKey(row.bucket));
		if (!bucket) continue;
		const provider = providerName(row.harness);
		const value = showCost ? row.costUsd : (row.input ?? 0) + (row.output ?? 0);
		if (value !== null)
			bucket.set(provider, (bucket.get(provider) ?? 0) + value);
	}
	if (showCost && usdPerCredit !== null) {
		for (const row of usage.credits) {
			const bucket = buckets.get(bucketKey(row.bucket));
			if (bucket)
				bucket.set(
					creditsName,
					(bucket.get(creditsName) ?? 0) + row.credits * usdPerCredit,
				);
		}
	}
	const dailyCloudflare = new Map<string, number>();
	for (const row of cloudflare?.rows ?? [])
		dailyCloudflare.set(
			row.day,
			(dailyCloudflare.get(row.day) ?? 0) + row.costMicros,
		);
	for (const [day, costMicros] of dailyCloudflare)
		buckets.get(day)?.set(cloudflareName, costMicros / 1_000_000);
	const shares = new Map<string, number>();
	const bars = Array.from(buckets, ([bucket, values]) => {
		let positive = 0;
		let negative = 0;
		for (const [provider, value] of values) {
			if (value < 0) negative += value;
			else {
				shares.set(provider, (shares.get(provider) ?? 0) + value);
				positive += value;
			}
		}
		return { bucket, values, positive, negative };
	});
	const max = Math.max(0, ...bars.map((bar) => bar.positive));
	const min = Math.min(0, ...bars.map((bar) => bar.negative));
	const range = max - min;
	const total = bars.reduce((sum, bar) => sum + bar.positive, 0);
	const describeValue = (value: number) =>
		showCost ? formatUsd(value) : formatCount(value);
	const label = (bucket: string) =>
		chartHourly
			? formatDateTime(bucket + ":00:00Z", { hour: "numeric", timeZone: "UTC" })
			: formatDateTime(bucket + "T00:00:00Z", {
					month: "short",
					day: "numeric",
					timeZone: "UTC",
				});
	const unpriced = summary.runs - summary.priced;
	return (
		<>
			<TabsContent value="Overview" keepMounted>
				<LayerCard>
					<LayerCardPrimary className="grid gap-4">
						<section
							aria-label={showCost ? "Cost estimate" : "Measured tokens"}
							className="grid min-w-0 gap-3"
						>
							<div className="flex flex-wrap items-baseline gap-x-3">
								<p className="text-4xl font-semibold tabular-nums">
									{showCost
										? formatUsd(totalCost)
										: formatCompact(summary.tokens)}
								</p>
								<span className="type-tedix-body text-kumo-subtle">
									{showCost ? "estimate" : "measured tokens"}
								</span>
								{summary.runs > 0 && (
									<Button
										variant="ghost"
										size="sm"
										disabled={unpriced === 0}
										onClick={() => openDetail("unpriced")}
									>
										{formatPercent(unpriced / summary.runs)} of runs unpriced
									</Button>
								)}
							</div>
							{showCost && (
								<p className="type-tedix-body text-kumo-subtle">
									Agent runs {formatUsd(summary.cost)}
									{creditCount > 0 && (
										<>
											{" "}
											· {creditsName} {formatCount(creditCount)}{" "}
											{creditCost === null
												? "(USD estimate unavailable)"
												: `(${formatUsd(creditCost)} estimated)`}
										</>
									)}
								</p>
							)}
							{range > 0 ? (
								<figure
									aria-label={`${mode} by provider and ${chartHourly ? "hour" : "day"} (UTC)`}
								>
									<div
										className="flex h-40 items-stretch gap-px border-b border-kumo-hairline pt-1 sm:gap-1"
										role="list"
									>
										{bars.map(({ bucket, values, positive, negative }) => (
											<div
												key={bucket}
												role="listitem"
												className="relative min-w-0 flex-1"
												title={[
													label(bucket),
													...(incompleteCloudflareDays.has(bucket)
														? ["Cloudflare billing pending"]
														: []),
													...Array.from(
														values,
														([name, value]) =>
															`${name} ${describeValue(value)}`,
													),
												].join(" · ")}
												aria-label={[
													label(bucket),
													...(incompleteCloudflareDays.has(bucket)
														? ["Cloudflare billing pending"]
														: []),
													...Array.from(
														values,
														([name, value]) =>
															`${name} ${describeValue(value)}`,
													),
												].join(", ")}
											>
												<div
													className="absolute flex w-full flex-col-reverse overflow-hidden rounded-t-sm"
													style={{
														bottom: `${(-100 * min) / range}%`,
														height: `${(100 * positive) / range}%`,
													}}
												>
													{series.map((name) => {
														const value = values.get(name) ?? 0;
														return (
															value > 0 && (
																<div
																	key={name}
																	style={{
																		backgroundColor: colors.get(name),
																		height: `${(100 * value) / positive}%`,
																	}}
																/>
															)
														);
													})}
												</div>
												{negative < 0 && (
													<div
														className="absolute w-full rounded-b-sm"
														style={{
															top: `${(100 * max) / range}%`,
															height: `${(-100 * negative) / range}%`,
															backgroundColor: colors.get(cloudflareName),
														}}
													/>
												)}
											</div>
										))}
									</div>
									<figcaption className="flex justify-between pt-2 type-tedix-caption text-kumo-subtle">
										<span>{label(bars[0]!.bucket)}</span>
										<span>UTC</span>
										<span>{label(bars.at(-1)!.bucket)}</span>
									</figcaption>
								</figure>
							) : (
								<p className="border-y border-kumo-hairline py-5 type-tedix-body text-kumo-subtle">
									No {showCost ? "priced usage" : "measured tokens"} to chart in
									this period.
								</p>
							)}
						</section>
						{total > 0 && (
							<section
								aria-label="Usage share by provider"
								className="grid gap-2"
							>
								<div
									className="flex h-2 overflow-hidden rounded-full"
									aria-hidden="true"
								>
									{series.map((name) => (
										<div
											key={name}
											style={{
												backgroundColor: colors.get(name),
												width: `${(100 * (shares.get(name) ?? 0)) / total}%`,
											}}
										/>
									))}
								</div>
								<ul className="flex flex-wrap gap-x-4 gap-y-1 type-tedix-caption">
									{series
										.filter((name) => (shares.get(name) ?? 0) > 0)
										.map((name) => (
											<li key={name} className="flex items-center gap-1.5">
												<span
													aria-hidden="true"
													className="size-2 rounded-full"
													style={{ backgroundColor: colors.get(name) }}
												/>
												{name}{" "}
												<span className="text-kumo-subtle">
													{formatPercent((shares.get(name) ?? 0) / total)}
												</span>
											</li>
										))}
								</ul>
							</section>
						)}
					</LayerCardPrimary>
				</LayerCard>
			</TabsContent>
			<TabsContent value="Models" keepMounted>
				<UsageTable
					label="Usage by model"
					emptyTitle="No model usage in this period"
					rows={models}
					rowKey={(row) => JSON.stringify(row.model)}
					nameHeader="Model"
					name={(row) => row.model ?? MODEL_NOT_REPORTED}
					renderName={(row) => (
						<Button
							type="button"
							variant="link"
							multiline
							className="break-all !font-medium text-left"
							onClick={() => openDetail({ model: row.model })}
						>
							{row.model ?? MODEL_NOT_REPORTED}
						</Button>
					)}
					metrics={[
						{ label: "Runs", value: (row) => formatCount(row.runs) },
						{
							label: "Tokens",
							value: (row) =>
								row.tokens === null ? "—" : formatCount(row.tokens),
						},
						{
							label: "Cached %",
							value: (row) =>
								row.cachedShare === null ? "—" : formatPercent(row.cachedShare),
						},
						{ label: "Cost", value: (row) => formatUsd(row.cost) },
						{
							label: "Cost per run",
							value: (row) =>
								formatUsd(row.cost === null ? null : row.cost / row.priced),
						},
						{
							label: "Cost per 1M tokens",
							value: (row) => formatUsd(row.costPerMillion),
						},
						{
							label: "Unpriced runs",
							value: (row) => formatPercent((row.runs - row.priced) / row.runs),
						},
					]}
					actions={(row) => (
						<DropdownMenuItem onClick={() => openDetail({ model: row.model })}>
							View breakdown
						</DropdownMenuItem>
					)}
				/>
			</TabsContent>
			<TabsContent value="Projects" keepMounted>
				<ProjectCosts rows={usage.projects} />
			</TabsContent>
			<TabsContent value="Results" keepMounted>
				<div className="grid gap-4">
					{canManageRouting && (
						<div>
							<Button
								render={<a href="/account/settings/routing" />}
								size="sm"
								variant="secondary"
							>
								Routing settings
							</Button>
						</div>
					)}
					<section className="grid min-w-0 gap-2">
						<h2 className="type-tedix-section">Success by model</h2>
						<UsageTable
							label="Success by model"
							emptyTitle="No model results in this period"
							rows={usage.modelOutcomes}
							rowKey={(row) => JSON.stringify(row.model)}
							nameHeader="Model"
							name={(row) => row.model ?? MODEL_NOT_REPORTED}
							metrics={[
								{ label: "Runs", value: (row) => formatCount(row.attempts) },
								{
									label: "Success rate",
									value: (row) => (
										<>
											{formatPercent(row.successRate)}{" "}
											<span className="text-kumo-subtle">
												({formatCount(row.succeeded)})
											</span>
										</>
									),
								},
								{
									label: "Cost per success",
									value: (row) => formatUsd(row.costPerSuccessUsd),
								},
							]}
							actions={(row) =>
								models.some((item) => item.model === row.model) ? (
									<DropdownMenuItem
										onClick={() => openDetail({ model: row.model })}
									>
										View breakdown
									</DropdownMenuItem>
								) : null
							}
						/>
					</section>
					{usage.overEstimate.length > 0 && (
						<section aria-label="Over estimate">
							<h2 className="font-semibold">Over estimate</h2>
							<ul className="divide-y divide-kumo-hairline type-tedix-body">
								{usage.overEstimate.map((row) => (
									<li
										key={row.workItemId}
										className="flex flex-wrap justify-between gap-2 py-2"
									>
										<WorkLink id={row.workItemId} />
										<span>
											{formatUsd(row.actualUsd)} used ·{" "}
											{formatUsd(row.expectedUsd)} estimated
										</span>
									</li>
								))}
							</ul>
						</section>
					)}
				</div>
			</TabsContent>
			<TabsContent value="Providers" keepMounted>
				<div className="grid gap-4">
					{usage.bedrock && (
						<section className="grid gap-2" aria-label="aws-bedrock usage">
							<h2 className="font-semibold">Amazon Bedrock</h2>
							<p className="type-tedix-body">
								Calls: {formatCount(usage.bedrock.calls)} · Tokens:{" "}
								{formatCount(usage.bedrock.tokens)}
								{` · ${formatUsd(usage.bedrock.estimatedCostUsd)} estimated AWS cost`}
								{usage.bedrock.unpricedCalls > 0 &&
									` · Unpriced calls: ${formatCount(usage.bedrock.unpricedCalls)}`}
							</p>
						</section>
					)}
					{usage.cloudflare && <CloudflareCostTable usage={usage.cloudflare} />}
					{!usage.bedrock && !usage.cloudflare && (
						<p className="text-kumo-subtle">
							No provider billing data in this period.
						</p>
					)}
				</div>
			</TabsContent>
			<Sheet open={showDetail} onOpenChange={setShowDetail}>
				<SheetContent size="md">
					<SheetHeader>
						<SheetTitle>
							{model ? (model.model ?? MODEL_NOT_REPORTED) : "Unpriced runs"}
						</SheetTitle>
						<SheetDescription>
							{model
								? `${formatCount(model.runs)} runs · ${formatCount(model.runs - model.priced)} unpriced`
								: `Showing ${formatCount(usage.unpriced.length)} of ${formatCount(unpriced)} unpriced runs.`}
						</SheetDescription>
					</SheetHeader>
					<div className="px-5 pb-5">
						{model ? (
							<ModelBreakdown rows={model.rows} />
						) : (
							<ul className="divide-y divide-kumo-hairline type-tedix-body">
								{usage.unpriced.map((row) => (
									<li key={row.attemptId} className="grid gap-1 py-2">
										<span>
											{providerName(row.harness)} ·{" "}
											{row.model ?? MODEL_NOT_REPORTED}
										</span>
										<span className="text-kumo-subtle">
											{formatDateTime(new Date(row.startedAt))} ·{" "}
											<WorkLink id={row.workItemId} />
										</span>
									</li>
								))}
							</ul>
						)}
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
}

function WorkLink({ id }: { id: string }) {
	return (
		<Link href={`/work/items/${encodeURIComponent(id)}`}>
			Work {id.slice(0, 8)}
		</Link>
	);
}

function UsageTable<Row extends Record<string, unknown>>({
	label,
	emptyTitle,
	rows,
	rowKey,
	nameHeader,
	name,
	renderName = name,
	metrics,
	actions,
}: {
	label: string;
	emptyTitle: string;
	rows: Row[];
	rowKey: (row: Row) => string;
	nameHeader: string;
	name: (row: Row) => string;
	renderName?: (row: Row) => ReactNode;
	metrics: { label: string; value: (row: Row) => ReactNode }[];
	actions?: (row: Row) => ReactNode;
}) {
	const actionLabel = (row: Row) => `Actions for ${name(row)}`;
	return (
		<ListLayout
			aria-label={label}
			isEmpty={rows.length === 0}
			empty={
				<ListEmpty
					title={emptyTitle}
					description="Choose a different usage period."
				/>
			}
		>
			<DataTable
				data={rows}
				rowKey={rowKey}
				scrollLabel={label}
				tableClassName="tabular-nums"
				columns={[
					{
						header: nameHeader,
						accessor: renderName,
						cellClassName: "break-all font-medium",
					},
					...metrics.map((metric) => ({
						header: metric.label,
						accessor: metric.value,
						align: "right" as const,
						headerClassName: "whitespace-nowrap",
					})),
				]}
				rowActions={actions}
				rowActionsLabel={actionLabel}
				collectionItem={(row) => {
					const items = actions?.(row);
					return (
						<li className="grid gap-2 p-3">
							<div className="flex items-start justify-between gap-2">
								<div className="min-w-0 break-all type-tedix-control">
									{renderName(row)}
								</div>
								{items ? (
									<RowActionsMenu label={actionLabel(row)}>
										{items}
									</RowActionsMenu>
								) : null}
							</div>
							<dl className="grid grid-cols-2 gap-2 type-tedix-caption tabular-nums">
								{metrics.map(({ label, value }) => (
									<div key={label}>
										<dt className="text-kumo-subtle">{label}</dt>
										<dd>{value(row)}</dd>
									</div>
								))}
							</dl>
						</li>
					);
				}}
			/>
		</ListLayout>
	);
}

function ProjectCosts({ rows }: { rows: AgentUsage["projects"] }) {
	const projectName = (row: (typeof rows)[number]) =>
		row.projectId === null
			? "No project"
			: (row.name ?? `Project ${row.projectId.slice(0, 8)}`);
	const projectHref = (id: string) =>
		`/work/projects/${encodeURIComponent(id)}`;
	return (
		<section className="grid min-w-0 gap-2">
			<h2 className="type-tedix-section">Cost by project</h2>
			<UsageTable
				label="Cost by project"
				emptyTitle="No project costs in this period"
				rows={rows}
				rowKey={(row) => row.projectId ?? ""}
				nameHeader="Project"
				name={projectName}
				renderName={(row) =>
					row.projectId === null ? (
						projectName(row)
					) : (
						<Link href={projectHref(row.projectId)}>{projectName(row)}</Link>
					)
				}
				metrics={[
					{ label: "Runs", value: (row) => formatCount(row.runs) },
					{ label: "Cost", value: (row) => formatUsd(row.costUsd) },
					{
						label: "Unpriced runs",
						value: (row) => formatCount(row.unpricedRuns),
					},
					{
						label: "Cost per completed item",
						value: (row) => formatUsd(row.costPerCompletedItemUsd),
					},
				]}
				actions={(row) =>
					row.projectId === null ? null : (
						<DropdownMenuLinkItem href={projectHref(row.projectId)}>
							Open project
						</DropdownMenuLinkItem>
					)
				}
			/>
		</section>
	);
}

function ModelBreakdown({ rows }: { rows: AgentUsage["groups"] }) {
	const basisLabels: Record<string, string> = {
		metered_rate: "Metered estimate",
		subscription_share: "Subscription estimate",
	};
	return (
		<ul className="divide-y divide-kumo-hairline type-tedix-body">
			{Array.from(
				groupBy(rows, (row) => providerName(row.harness)),
				([provider, groups]) => {
					const model = totals(groups);
					return (
						<li key={provider} className="grid gap-1 py-3">
							<strong>{provider}</strong>
							<span>
								{formatCount(model.runs)} runs · {formatUsd(model.cost)}
							</span>
							{model.tokens !== null && (
								<span>
									{formatCount(model.input)} input · {formatCount(model.cached)}{" "}
									cached · {formatCount(model.output)} output
								</span>
							)}
							{Array.from(
								groupBy(groups, (group) => group.basis),
								([basis, group]) => (
									<span key={String(basis)} className="text-kumo-subtle">
										{basis ? (basisLabels[basis] ?? basis) : "Unpriced"} ·{" "}
										{formatCount(totals(group).runs)} runs{" "}
										{basis && `· ${formatUsd(totals(group).cost)}`}
									</span>
								),
							)}
						</li>
					);
				},
			)}
		</ul>
	);
}

function CloudflareCostTable({
	usage,
}: {
	usage: NonNullable<AgentUsage["cloudflare"]>;
}) {
	const products = Array.from(
		groupBy(usage.rows, (row) => row.service),
		([name, rows]) => ({
			name,
			costMicros: rows.reduce((sum, row) => sum + row.costMicros, 0),
		}),
	).sort((a, b) => b.costMicros - a.costMicros || a.name.localeCompare(b.name));
	const billedMicros = products.reduce((sum, row) => sum + row.costMicros, 0);
	const ai = usage.workersAi;
	const variance =
		ai?.expectedCredits == null || ai.expectedCredits === 0
			? null
			: Math.abs(ai.chargedCredits - ai.expectedCredits) / ai.expectedCredits;
	const outOfRange =
		(variance !== null && variance > 0.1) ||
		(ai?.expectedCredits === 0 && ai.chargedCredits > 0);
	return (
		<section className="grid gap-2" aria-label="Cloudflare billed usage">
			<h2 className="font-semibold">Cloudflare billed usage</h2>
			{!!usage.incompleteDays?.length && (
				<p className="type-tedix-body text-kumo-subtle">
					Cloudflare billing pending for {usage.incompleteDays.join(", ")}{" "}
					(UTC).
				</p>
			)}
			<ListLayout
				isEmpty={products.length === 0}
				empty={
					<ListEmpty
						title="No daily Cloudflare billing data in this period"
						description="Choose a different usage period."
					/>
				}
			>
				<DataTable
					data={products}
					rowKey="name"
					scrollLabel="Cloudflare products"
					tableClassName="tabular-nums"
					columns={[
						{ header: "Product", accessor: "name" },
						{
							header: "Billed cost",
							align: "right",
							accessor: (row) => formatUsdMicros(row.costMicros),
						},
					]}
					footer={
						<TableRow>
							<TableHead scope="row">
								{usage.incompleteDays?.length
									? "Total for available days"
									: "Cloudflare total"}
							</TableHead>
							<TableCell className="text-right font-semibold">
								{formatUsdMicros(billedMicros)}
							</TableCell>
						</TableRow>
					}
				/>
			</ListLayout>
			{ai ? (
				<p className="type-tedix-body">
					Workers AI ·{" "}
					{ai.neurons === null
						? "Neuron count unavailable"
						: `${formatCount(ai.neurons)} neurons`}{" "}
					· {formatUsdMicros(ai.billedMicros)} billed ·{" "}
					{formatCount(ai.chargedCredits)} Tedix credits charged
					{ai.expectedCredits !== null &&
						` · ${formatCount(ai.expectedCredits)} estimated credits at standard AI pricing`}
					{outOfRange && (
						<strong className="block text-kumo-warning">
							{variance === null
								? "Credits were charged against a zero bill."
								: `Difference exceeds 10% (${formatPercent(variance)}).`}
						</strong>
					)}
				</p>
			) : (
				products.length > 0 && (
					<p className="type-tedix-body text-kumo-subtle">
						Workers AI reconciliation is unavailable for this period.
					</p>
				)
			)}
		</section>
	);
}

function PlanLimits({ usage }: { usage: AgentUsage }) {
	const cloudflare = usage.cloudflare;
	const creditBalance = cloudflare?.balance;
	const estimatedRemaining = creditBalance?.estimatedRemainingCents;
	const knownKeys = new Set(plans.flatMap(([, ...keys]) => keys));
	const displayedPlans = [
		...plans,
		...Object.entries(usage.limits)
			.filter(([key]) => !knownKeys.has(key))
			.map(([key, reading]) => [reading.label ?? providerName(key), key]),
	];
	return (
		<section aria-label="Plan limits" className="divide-y divide-kumo-hairline">
			<div className="grid gap-2 py-4">
				<h2 className="type-tedix-section font-semibold">
					Plan usage not linked to recorded runs
				</h2>
				{usage.planMovement?.length ? (
					<ul className="grid gap-2 type-tedix-body">
						{usage.planMovement.map((movement) => (
							<li
								key={JSON.stringify([
									movement.provider,
									movement.window,
									movement.resetAt,
								])}
							>
								<span className="capitalize">
									{providerName(movement.provider)} · {movement.window}
								</span>
								{" · "}
								{formatPercentPoints(movement.observedPercent)} of allowance
								used
								{" · "}
								{movement.unexplainedUsd === null
									? "Plan price unavailable"
									: `${formatUsd(movement.unexplainedUsd)} difference (${formatUsd(movement.observedUsd)} estimated plan use, ${formatUsd(movement.recordedAttemptCostUsd)} recorded on runs)`}
								{movement.unpricedAttempts > 0 &&
									` · ${movement.unpricedAttempts} runs without recorded costs`}
								<div className="type-tedix-caption text-kumo-subtle">
									{formatDateTime(movement.from)} to{" "}
									{formatDateTime(movement.to)}
								</div>
							</li>
						))}
					</ul>
				) : (
					<p className="type-tedix-body text-kumo-subtle">
						No comparable plan increases observed in this period.
					</p>
				)}
			</div>
			{cloudflare && (
				<div className="grid gap-2 py-4 sm:grid-cols-[10rem_1fr]">
					<h2 className="type-tedix-section font-semibold">
						Cloudflare startup credits
					</h2>
					<div className="grid min-w-0 gap-1 type-tedix-body">
						{creditBalance ? (
							<>
								<span>
									Confirmed: {formatUsd(creditBalance.remainingCents / 100)} of{" "}
									{formatUsd(creditBalance.originalCents / 100)} remaining ·{" "}
									{formatUsd(
										(creditBalance.originalCents -
											creditBalance.remainingCents) /
											100,
									)}{" "}
									used
								</span>
								<span>
									{estimatedRemaining == null
										? "Estimated credit drawdown unavailable"
										: `Estimated: ${formatUsd(estimatedRemaining / 100)} remaining · ${formatUsd((creditBalance.originalCents - estimatedRemaining) / 100)} used`}
								</span>
							</>
						) : (
							<span className="text-kumo-subtle">
								Credit balance unavailable
							</span>
						)}
						<span>
							{cloudflare.recentDailyCostMicros === null
								? "Seven-day billing average unavailable"
								: `${formatUsdMicros(cloudflare.recentDailyCostMicros)} per day in gross billed usage over the last 7 complete UTC days`}
						</span>
					</div>
				</div>
			)}
			{displayedPlans.map(([name, ...keys]) => {
				const reading = keys
					.flatMap((key) => usage.limits[key] ?? [])
					.sort((a, b) => b.observedAt - a.observedAt)[0];
				return (
					<div
						key={keys[0]}
						className="grid gap-2 py-4 sm:grid-cols-[10rem_1fr]"
					>
						<h2 className="type-tedix-section font-semibold">{name}</h2>
						<div className="grid min-w-0 gap-3 type-tedix-body">
							{reading ? (
								<>
									{reading.plan && <span>{reading.plan}</span>}
									{reading.windows.map((window, index) => {
										const { usedPercent, resetAt, durationMinutes } = window;
										const pace =
											resetAt && durationMinutes
												? Math.max(
														0,
														Math.min(
															1,
															1 -
																(resetAt - reading.observedAt) /
																	(durationMinutes * 60_000),
														),
													)
												: null;
										return (
											<div
												key={`${window.name}-${index}`}
												className="grid gap-1"
											>
												<div className="flex flex-wrap justify-between gap-x-3">
													<span>
														{window.name} ·{" "}
														{usedPercent === undefined
															? "Usage unavailable"
															: `${formatPercentPoints(usedPercent)} used`}
													</span>
													<span className="text-kumo-subtle">
														{resetAt
															? `${resetAt >= Date.parse(usage.to) ? "Resets" : "Reset"} ${formatDateTime(resetAt)}`
															: "Reset time unavailable"}
													</span>
												</div>
												{usedPercent !== undefined && (
													<div
														className="relative my-1 h-2 rounded-full bg-kumo-recessed"
														role="img"
														aria-label={`${formatPercentPoints(usedPercent)} used${pace === null ? "" : `, even pace ${formatPercent(pace)}`}`}
													>
														<div
															className="h-full rounded-full bg-kumo-brand"
															style={{ width: `${usedPercent}%` }}
														/>
														{pace !== null && (
															<span
																title={`Even pace ${formatPercent(pace)}`}
																className="absolute -inset-y-1 border-l-2 border-dotted border-current text-kumo-strong"
																style={{ left: `${pace * 100}%` }}
															/>
														)}
													</div>
												)}
											</div>
										);
									})}
									{reading.credits && (
										<span>
											{formatCount(reading.credits.balance)} credits remaining
										</span>
									)}
									<span className="type-tedix-caption text-kumo-subtle">
										Read {formatDateTime(reading.observedAt)}
									</span>
								</>
							) : (
								<span className="text-kumo-subtle">No reading available</span>
							)}
						</div>
					</div>
				);
			})}
		</section>
	);
}
