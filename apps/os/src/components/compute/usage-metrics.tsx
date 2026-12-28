import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName as providerName } from "@tedix/api-contract/utils/agent-harness-name";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import {
	PageSection,
	SectionHeader,
	SectionTitle,
	SettingsSection,
} from "@/components/kumo/page";
import { Link } from "@/components/kumo/link";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { TabsContent } from "@/components/kumo/tabs";
import { formatBillingAmount } from "@/lib/billing-price";
import {
	formatCompact,
	formatCount,
	formatCredits,
	formatPercent,
	formatUsd,
} from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { CloudflareCostTable } from "./cloudflare-cost-table";
import { CloudflarePart, type CloudflareRead } from "./cloudflare-part";
import { byModel, creditsName, MODEL_NOT_REPORTED } from "./data";
import { ModelBreakdown } from "./model-breakdown";
import { ProjectCosts } from "./project-costs";
import { ProviderUsageChart } from "./provider-usage-chart";
import { formatUnpricedReason } from "./usage-formatters";
import { usageChartData } from "./usage-series";
import { UsageTable } from "./usage-table";

export function UsageMetrics({
	usage,
	cloudflare,
	mode,
	hourly,
	periodLabel,
	onSectionChange,
	canManageRouting,
}: {
	usage: AgentUsage & {
		coverage?: { reason: string; runs: number }[];
		cacheBreakdown?: {
			model: string;
			runs: number;
			cacheReadUsd: number;
			cacheWriteUsd: number;
		}[];
	};
	cloudflare: CloudflareRead;
	mode: "Cost" | "Tokens";
	hourly: boolean;
	periodLabel: string;
	onSectionChange: (section: "Providers" | "Limits" | "Models") => void;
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
	const showCost = mode === "Cost";
	const { summary, creditCount, creditCost, totalCost, chart } = usageChartData(
		usage,
		hourly,
		showCost,
	);
	const models = byModel(usage.groups, showCost);
	const model =
		detail && detail !== "unpriced"
			? models.find((item) => item.model === detail.model)
			: undefined;
	const unpriced = summary.runs - summary.priced;
	const missingCreditRate = creditCount > 0 && creditCost === null;
	const partial = unpriced > 0 || missingCreditRate;
	const creditValue = formatBillingAmount(
		creditCount * CREDIT_VALUE_EUR_MICROS,
		"eur",
	);
	const creditRate = formatBillingAmount(CREDIT_VALUE_EUR_MICROS, "eur");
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
						label={
							showCost
								? partial && totalCost !== null
									? "Partial estimate (USD)"
									: "Estimated cost (USD)"
								: "Measured tokens"
						}
						value={
							showCost ? formatUsd(totalCost) : formatCompact(summary.tokens)
						}
						description={
							showCost
								? totalCost === null
									? "No cost estimate available"
									: `${periodLabel} · Run estimates before credits: ${formatUsd(summary.cost)}`
								: undefined
						}
					/>
					<MetricItem
						emphasis="dialog"
						label="Tedix-managed runs"
						value={formatCount(summary.runs)}
					/>
					<MetricItem
						emphasis="dialog"
						label="Unpriced runs"
						value={formatCount(unpriced)}
						description={
							summary.runs === 0 ? undefined : unpriced === 0 ? (
								`${formatPercent(0)} of runs unpriced`
							) : (
								<Button
									variant="link"
									className="h-auto p-0 type-tedix-label"
									onClick={() => openDetail("unpriced")}
								>
									{formatPercent(unpriced / summary.runs)} of runs unpriced
								</Button>
							)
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
									: `${formatUsd(creditCost)} estimated (USD)`
								: undefined
						}
					/>
				</MetricGrid>
				<div className="grid gap-1 type-tedix-body text-kumo-subtle">
					<p>
						Run counts and tokens cover finished Tedix-managed Work attempts.
						Running attempts can appear after they finish and usage is recorded.
						Tedix credits show metered use. Shared account bills are separate.
					</p>
					{summary.runs === 0 && (
						<p>No finished managed runs were recorded in this period.</p>
					)}
					{showCost && (
						<p>
							{missingCreditRate
								? "No exchange rate available. The estimate uses priced runs only."
								: creditCost !== null
									? "The USD value of credits replaces the corresponding run costs in the estimate."
									: "Run costs are estimates. Check your provider invoice for actual charges."}
						</p>
					)}
					{creditCount > 0 && (
						<p>
							{periodLabel}: {formatCredits(creditCount)} at {creditRate} per
							credit = {creditValue} (EUR) before currency conversion. The
							credit balance in Overview covers the trial or billing period.
						</p>
					)}
					{unpriced > 0 && (
						<p>Unpriced runs are excluded from run estimates.</p>
					)}
					{usage.coverage?.length ? (
						<ul aria-label="Run coverage">
							{usage.coverage.map((row) => (
								<li key={row.reason}>
									{formatUnpricedReason(row.reason)}: {formatCount(row.runs)}
								</li>
							))}
						</ul>
					) : null}
					<div className="flex flex-wrap gap-x-4">
						<Button
							variant="link"
							size="sm"
							onClick={() => onSectionChange("Models")}
						>
							Models and cache costs
						</Button>
						<Button
							variant="link"
							size="sm"
							onClick={() => onSectionChange("Providers")}
						>
							Provider billing
						</Button>
						<Button
							variant="link"
							size="sm"
							onClick={() => onSectionChange("Limits")}
						>
							Balances and plan limits
						</Button>
					</div>
				</div>
				<ProviderUsageChart chart={chart} mode={mode} />
				<SettingsSection
					heading="Top models"
					description="Open a model breakdown to see how its runs were priced."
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
			<TabsContent
				value="Models"
				keepMounted
				className="grid gap-tedix-section"
			>
				<VertexImageUsage rows={usage.vertexImages ?? []} />
				<SettingsSection
					heading="Estimated cache costs"
					description="Only recorded segments are shown. These costs are part of run estimates."
				>
					{usage.cacheBreakdown ? (
						<UsageTable
							label="Cache costs by model"
							emptyTitle="No cache cost segments recorded in this period"
							rows={usage.cacheBreakdown}
							rowKey={(row) => row.model}
							nameHeader="Model"
							name={(row) => row.model}
							metrics={[
								{ label: "Runs", value: (row) => formatCount(row.runs) },
								{
									label: "Cache reads",
									value: (row) => formatUsd(row.cacheReadUsd),
								},
								{
									label: "Cache writes",
									value: (row) => formatUsd(row.cacheWriteUsd),
								},
							]}
						/>
					) : (
						<p className="type-tedix-body text-kumo-subtle">
							Cache cost breakdown unavailable.
						</p>
					)}
				</SettingsSection>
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
							className="break-all !font-normal text-left !text-kumo-default"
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
							label: "Per 1M tokens",
							value: (row) => formatUsd(row.costPerMillion),
						},
						{
							label: "Unpriced",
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
				<div className="grid gap-tedix-section">
					<PageSection>
						<SectionHeader className="items-center">
							<SectionTitle>Success by model</SectionTitle>
							{canManageRouting && (
								<Button
									render={<a href="/account/settings/routing" />}
									size="sm"
									variant="outline"
								>
									Routing settings
								</Button>
							)}
						</SectionHeader>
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
					</PageSection>
					{usage.overEstimate.length > 0 && (
						<PageSection aria-label="Over estimate">
							<SectionTitle>Over estimate</SectionTitle>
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
						</PageSection>
					)}
				</div>
			</TabsContent>
			<TabsContent value="Providers" keepMounted>
				<div className="grid gap-tedix-section">
					<p className="type-tedix-body text-kumo-subtle">
						Provider totals can overlap with run estimates. Shared account bills
						may include other usage. These amounts are shown separately.
					</p>
					{usage.bedrock && (
						<PageSection aria-label="aws-bedrock usage">
							<SectionTitle>Amazon Bedrock</SectionTitle>
							<p className="type-tedix-body">
								Calls: {formatCount(usage.bedrock.calls)} · Tokens:{" "}
								{formatCount(usage.bedrock.tokens)}
								{` · ${formatUsd(usage.bedrock.estimatedCostUsd)} estimated AWS cost`}
								{usage.bedrock.unpricedCalls > 0 &&
									` · Unpriced calls: ${formatCount(usage.bedrock.unpricedCalls)}`}
							</p>
						</PageSection>
					)}
					<CloudflarePart read={cloudflare}>
						{(bill) => <CloudflareCostTable usage={bill} />}
					</CloudflarePart>
					{!usage.bedrock &&
						!cloudflare.data?.cloudflare &&
						!cloudflare.isLoading &&
						!cloudflare.isError && (
							<p className="type-tedix-body text-kumo-subtle">
								No provider data in this period.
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
								: usage.unpriced.length
									? `Showing ${formatCount(usage.unpriced.length)} of ${formatCount(unpriced)} unpriced runs.`
									: "Individual run details are unavailable for this period."}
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
												{formatUnpricedReason(row.reason)}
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

const imageSourceNames: Record<string, string> = {
	"vertex-direct:workspace-image": "Workspace chat",
	"vertex-direct:skill-media-bridge": "Product-video keyframes",
};

function VertexImageUsage({
	rows,
}: {
	rows: NonNullable<AgentUsage["vertexImages"]>;
}) {
	if (rows.length === 0) return null;
	return (
		<SettingsSection
			heading="Image generation"
			description="Google Vertex costs cover priced calls only. These calls do not use Tedix credits."
		>
			<UsageTable
				label="Google Vertex image generation"
				emptyTitle="No image generation in this period"
				rows={rows}
				rowKey={(row) => JSON.stringify([row.model, row.source])}
				nameHeader="Model"
				name={(row) => row.model}
				renderName={(row) => (
					<>
						{row.model}
						<div className="type-tedix-caption text-kumo-subtle">
							{imageSourceNames[row.source] ?? row.source}
						</div>
					</>
				)}
				metrics={[
					{ label: "Calls", value: (row) => formatCount(row.calls) },
					{ label: "Recorded images", value: (row) => formatCount(row.images) },
					{
						label: "Estimated cost",
						value: (row) => formatUsd(row.estimatedCostUsd),
					},
					{
						label: "Unpriced calls",
						value: (row) => formatCount(row.unpricedCalls),
					},
				]}
			/>
		</SettingsSection>
	);
}

function WorkLink({ id }: { id: string }) {
	return (
		<Link href={`/work/items/${encodeURIComponent(id)}`}>
			Work {id.slice(0, 8)}
		</Link>
	);
}
