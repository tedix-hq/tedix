import { formatDateTime } from "@/lib/time";
import {
	AgentUsagePeriodSchema,
	type AgentUsage,
	type AgentUsagePeriod,
} from "@tedix/api-contract/schemas/billing";
import { agentHarnessName } from "@tedix/api-contract/utils/agent-harness-name";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { AppLoading } from "@/components/app-loading";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { ChartPalette } from "@/components/kumo/event-chart";
import { LayerCard, LayerCardPrimary } from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import {
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { RestrictedNotice } from "@/components/restricted-notice";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@/components/kumo/tabs";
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
		<div className="grid min-w-0 gap-5">
			<PageHeader>
				<PageHeading>
					<PageTitle>Usage</PageTitle>
					<PageDescription>
						What your agents used and what it cost, by model and provider.
					</PageDescription>
				</PageHeading>
				{permissions.includes("billing:manage") && (
					<PageActions>
						<Button
							render={<a href="/admin/billing" />}
							size="sm"
							variant="secondary"
						>
							Billing and invoices
						</Button>
					</PageActions>
				)}
			</PageHeader>
			<Tabs
				value={activeSection}
				onValueChange={(value) => setSection(value as Section)}
				className="gap-4"
			>
				<TabsList aria-label="Usage sections" variant="line">
					{usageSections.map((value) => (
						<TabsTrigger key={value} value={value}>
							{value}
						</TabsTrigger>
					))}
				</TabsList>
				{showPeriod && (
					<div className="flex flex-wrap items-center justify-between gap-2">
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
						{(activeSection === "Overview" || activeSection === "Models") && (
							<SegmentedControl
								ariaLabel="Usage metric"
								value={mode}
								onValueChange={setMode}
								options={modes.map((value) => ({ value, label: value }))}
							/>
						)}
					</div>
				)}
				<TabsContent value="Budgets">
					<UsageBudgets />
				</TabsContent>
				{activeSection === "Budgets" ? null : !agent && context.isPending ? (
					<TabsContent value={activeSection}>
						<AppLoading />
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
						<AppLoading />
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
			</Tabs>
		</div>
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
										onClick={() => setDetail("unpriced")}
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
				{models.length > 0 ? (
					<div
						className="min-w-0 overflow-x-auto"
						role="region"
						aria-label="Usage by model"
						tabIndex={0}
					>
						<table className="w-full border-collapse type-tedix-body tabular-nums">
							<thead className="text-kumo-subtle">
								<tr>
									{[
										"Model",
										"Runs",
										"Tokens",
										"Cached %",
										"Cost",
										"Cost per run",
										"Cost per 1M tokens",
										"Unpriced runs",
									].map((heading) => (
										<th
											scope="col"
											key={heading}
											className="whitespace-nowrap px-2 py-2 text-right font-medium first:pl-0 first:text-left"
										>
											{heading}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{models.map((row) => (
									<tr
										key={JSON.stringify(row.model)}
										className="border-t border-kumo-hairline hover:bg-kumo-recessed"
										onClick={() => setDetail({ model: row.model })}
									>
										<th scope="row" className="py-2 text-left font-medium">
											<Button
												type="button"
												variant="link"
												multiline
												className="break-all !font-medium text-left text-inherit"
												onClick={(event) => {
													event.stopPropagation();
													setDetail({ model: row.model });
												}}
											>
												{row.model ?? MODEL_NOT_REPORTED}
											</Button>
										</th>
										<td className="px-2 text-right">{formatCount(row.runs)}</td>
										<td className="px-2 text-right">
											{row.tokens === null ? "—" : formatCount(row.tokens)}
										</td>
										<td className="px-2 text-right">
											{row.cachedShare === null
												? "—"
												: formatPercent(row.cachedShare)}
										</td>
										<td className="px-2 text-right">{formatUsd(row.cost)}</td>
										<td className="px-2 text-right">
											{formatUsd(
												row.cost === null ? null : row.cost / row.priced,
											)}
										</td>
										<td className="px-2 text-right">
											{formatUsd(row.costPerMillion)}
										</td>
										<td className="px-2 text-right">
											{formatPercent((row.runs - row.priced) / row.runs)}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				) : (
					<p className="text-kumo-subtle">No model usage in this period.</p>
				)}
			</TabsContent>
			<TabsContent value="Projects" keepMounted>
				{usage.projects.length > 0 ? (
					<ProjectCosts rows={usage.projects} />
				) : (
					<p className="text-kumo-subtle">No project costs in this period.</p>
				)}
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
					{usage.modelOutcomes.length > 0 ? (
						<section
							className="grid min-w-0 gap-2"
							aria-label="Success by model"
						>
							<h2 className="font-semibold">Success by model</h2>
							<div className="min-w-0 overflow-x-auto" tabIndex={0}>
								<table className="w-full border-collapse type-tedix-body tabular-nums">
									<thead className="text-kumo-subtle">
										<tr>
											{[
												"Model",
												"Runs",
												"Success rate",
												"Cost per success",
											].map((heading) => (
												<th
													key={heading}
													scope="col"
													className="whitespace-nowrap px-2 py-2 text-right font-medium first:pl-0 first:text-left"
												>
													{heading}
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{usage.modelOutcomes.map((row) => (
											<tr
												key={JSON.stringify(row.model)}
												className="border-t border-kumo-hairline"
											>
												<th
													scope="row"
													className="break-all py-2 text-left font-medium"
												>
													{row.model ?? MODEL_NOT_REPORTED}
												</th>
												<td className="px-2 text-right">
													{formatCount(row.attempts)}
												</td>
												<td className="px-2 text-right">
													{formatPercent(row.successRate)}{" "}
													<span className="text-kumo-subtle">
														({formatCount(row.succeeded)})
													</span>
												</td>
												<td className="px-2 text-right">
													{formatUsd(row.costPerSuccessUsd)}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						</section>
					) : (
						<p className="text-kumo-subtle">No model results in this period.</p>
					)}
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
			<Dialog
				open={detail !== null}
				onOpenChange={(open) => {
					if (!open) setDetail(null);
				}}
			>
				<DialogContent showCloseButton>
					<DialogHeader>
						<DialogTitle>
							{model ? (model.model ?? MODEL_NOT_REPORTED) : "Unpriced runs"}
						</DialogTitle>
						<DialogDescription>
							{model
								? `${formatCount(model.runs)} runs · ${formatCount(model.runs - model.priced)} unpriced`
								: `Showing ${formatCount(usage.unpriced.length)} of ${formatCount(unpriced)} unpriced runs.`}
						</DialogDescription>
					</DialogHeader>
					<div className="min-h-0 overflow-y-auto">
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
				</DialogContent>
			</Dialog>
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

function ProjectCosts({ rows }: { rows: AgentUsage["projects"] }) {
	return (
		<section className="grid min-w-0 gap-2" aria-label="Cost by project">
			<h2 className="font-semibold">Cost by project</h2>
			<div className="min-w-0 overflow-x-auto" tabIndex={0}>
				<table className="w-full border-collapse type-tedix-body tabular-nums">
					<thead className="text-kumo-subtle">
						<tr>
							{[
								"Project",
								"Runs",
								"Cost",
								"Unpriced runs",
								"Cost per completed item",
							].map((heading) => (
								<th
									key={heading}
									scope="col"
									className="whitespace-nowrap px-2 py-2 text-right font-medium first:pl-0 first:text-left"
								>
									{heading}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => (
							<tr
								key={row.projectId ?? ""}
								className="border-t border-kumo-hairline"
							>
								<th scope="row" className="py-2 text-left font-medium">
									{row.projectId === null ? (
										"No project"
									) : (
										<Link
											href={`/work/projects/${encodeURIComponent(row.projectId)}`}
										>
											{row.name ?? `Project ${row.projectId.slice(0, 8)}`}
										</Link>
									)}
								</th>
								<td className="px-2 text-right">{formatCount(row.runs)}</td>
								<td className="px-2 text-right">{formatUsd(row.costUsd)}</td>
								<td className="px-2 text-right">
									{formatCount(row.unpricedRuns)}
								</td>
								<td className="px-2 text-right">
									{formatUsd(row.costPerCompletedItemUsd)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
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
			{products.length ? (
				<table className="w-full border-collapse type-tedix-body tabular-nums">
					<thead className="text-kumo-subtle">
						<tr>
							<th scope="col" className="py-2 text-left font-medium">
								Product
							</th>
							<th scope="col" className="py-2 text-right font-medium">
								Billed cost
							</th>
						</tr>
					</thead>
					<tbody>
						{products.map(({ name, costMicros }) => (
							<tr key={name} className="border-t border-kumo-hairline">
								<th scope="row" className="py-2 text-left font-medium">
									{name}
								</th>
								<td className="text-right">{formatUsdMicros(costMicros)}</td>
							</tr>
						))}
					</tbody>
					<tfoot className="border-t border-kumo-hairline">
						<tr>
							<th scope="row" className="py-2 text-left">
								{usage.incompleteDays?.length
									? "Total for available days"
									: "Cloudflare total"}
							</th>
							<td className="text-right font-semibold">
								{formatUsdMicros(billedMicros)}
							</td>
						</tr>
					</tfoot>
				</table>
			) : (
				<p className="type-tedix-body text-kumo-subtle">
					No daily Cloudflare billing data is available for this period.
				</p>
			)}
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
