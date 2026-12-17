import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName as providerName } from "@tedix/api-contract/utils/agent-harness-name";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { ChartPalette } from "@/components/kumo/event-chart";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { SettingsSection } from "@/components/kumo/page";
import { Link } from "@/components/kumo/link";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { TabsContent } from "@/components/kumo/tabs";
import { useTheme } from "@/hooks/use-theme";
import {
	formatCompact,
	formatCount,
	formatPercent,
	formatUsd,
} from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { CloudflareCostTable } from "./cloudflare-cost-table";
import {
	byModel,
	cloudflareName,
	creditsName,
	MODEL_NOT_REPORTED,
	usageChartData,
} from "./data";
import { ModelBreakdown } from "./model-breakdown";
import { ProjectCosts } from "./project-costs";
import { UsageTable } from "./usage-table";

export function UsageMetrics({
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
	const showCost = mode === "Cost";
	const {
		summary,
		creditCount,
		creditCost,
		totalCost,
		incompleteCloudflareDays,
		chartHourly,
		series,
		shares,
		bars,
		max,
		min,
		range,
		total,
	} = usageChartData(usage, hourly, showCost);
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
	const colors = new Map(
		series.map((name, index) => [
			name,
			ChartPalette.categorical(index, theme === "dark"),
		]),
	);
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
			<TabsContent
				value="Overview"
				keepMounted
				className="grid gap-tedix-section"
			>
				<MetricGrid appearance="bounded" columns={4}>
					<MetricItem
						emphasis="dialog"
						label={showCost ? "Estimated cost" : "Measured tokens"}
						value={
							showCost ? formatUsd(totalCost) : formatCompact(summary.tokens)
						}
						description={
							showCost ? `Agent runs ${formatUsd(summary.cost)}` : undefined
						}
					/>
					<MetricItem
						emphasis="dialog"
						label="Runs"
						value={formatCount(summary.runs)}
					/>
					<MetricItem
						emphasis="dialog"
						label="Unpriced runs"
						value={formatCount(unpriced)}
						description={
							summary.runs > 0 ? (
								<Button
									variant="link"
									className="h-auto p-0 type-tedix-label"
									disabled={unpriced === 0}
									onClick={() => openDetail("unpriced")}
								>
									{formatPercent(unpriced / summary.runs)} of runs unpriced
								</Button>
							) : undefined
						}
					/>
					<MetricItem
						emphasis="dialog"
						label={creditsName}
						value={formatCount(creditCount)}
						description={
							creditCount > 0
								? creditCost === null
									? "USD estimate unavailable"
									: `${formatUsd(creditCost)} estimated`
								: undefined
						}
					/>
				</MetricGrid>
				<SettingsSection
					heading={showCost ? "Cost by provider" : "Tokens by provider"}
					description={`Each ${chartHourly ? "hour" : "day"} in this period, in UTC.`}
				>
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
												([name, value]) => `${name} ${describeValue(value)}`,
											),
										].join(" · ")}
										aria-label={[
											label(bucket),
											...(incompleteCloudflareDays.has(bucket)
												? ["Cloudflare billing pending"]
												: []),
											...Array.from(
												values,
												([name, value]) => `${name} ${describeValue(value)}`,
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
				</SettingsSection>
				<SettingsSection
					heading="Top models"
					description="The models that used the most in this period."
				>
					<UsageTable
						label="Top models"
						emptyTitle="No model usage in this period"
						rows={models.slice(0, 5)}
						rowKey={(row) => JSON.stringify(row.model)}
						nameHeader="Model"
						name={(row) => row.model ?? MODEL_NOT_REPORTED}
						metrics={[
							{ label: "Runs", value: (row) => formatCount(row.runs) },
							showCost
								? { label: "Cost", value: (row) => formatUsd(row.cost) }
								: {
										label: "Tokens",
										value: (row) =>
											row.tokens === null ? "—" : formatCount(row.tokens),
									},
						]}
						actions={(row) => (
							<DropdownMenuItem
								onClick={() => openDetail({ model: row.model })}
							>
								View breakdown
							</DropdownMenuItem>
						)}
					/>
				</SettingsSection>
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
										{row.reason && (
											<span className="text-kumo-subtle">
												{UNPRICED_REASONS[row.reason] ?? row.reason}
											</span>
										)}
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

const UNPRICED_REASONS: Record<string, string> = {
	provider_receipt_unpriced: "Provider receipt has no usable price",
	missing_provider_receipt: "Provider receipt is missing",
	expired_without_usage: "Run expired before usage was recorded",
	missing_usage: "Token usage was not recorded",
	missing_model_or_provider: "Model or provider was not recorded",
	missing_rate: "No governed rate matches the recorded usage",
	rate_scope_unavailable: "No usable rate in the selected scope",
	unpriced_mixed_model_samples: "Some model samples could not be priced",
	rate_lookup_failed: "Rate lookup failed",
	pricing_details_unavailable: "The run predates pricing diagnostics",
	no_subscription_allocation: "No plan cost could be allocated",
	missing_subscription_usage: "Subscription usage was not recorded",
};

function WorkLink({ id }: { id: string }) {
	return (
		<Link href={`/work/items/${encodeURIComponent(id)}`}>
			Work {id.slice(0, 8)}
		</Link>
	);
}
