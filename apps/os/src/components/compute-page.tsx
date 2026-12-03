import {
	AgentUsagePeriodSchema,
	type AgentUsage,
	type AgentUsagePeriod,
} from "@tedix/api-contract/schemas/billing";
import { CREDIT_VALUE_EUR_MICROS } from "@tedix/api-contract/utils/credit-pricing";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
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
import { Link } from "@/components/kumo/link";
import {
	PageActions,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { RestrictedNotice } from "@/components/restricted-notice";
import { useTheme } from "@/hooks/use-theme";
import { formatCount } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const modes = ["Cost", "Tokens", "Limits"] as const;
type Mode = (typeof modes)[number];
const providerNames: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude",
	claude: "Claude",
	"thread-host": "Thread host",
	opencode: "OpenCode",
	antigravity: "Antigravity",
	tedi: "Tedis",
};
const providerName = (harness: string) => providerNames[harness] ?? harness;
const creditsName = "Tedix credits";
const plans = [
	["Codex", "codex"],
	["Claude Max", "claude-code", "claude"],
	["Antigravity", "antigravity"],
	["Azure credits", "azure-openai", "azure"],
	["Google credits", "google", "vertex-ai"],
	["Cloudflare credits", "cloudflare", "workers-ai"],
	[creditsName, "tedix-credits"],
];
const usd = new Intl.NumberFormat(undefined, {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 6,
});
const dateTime = new Intl.DateTimeFormat(undefined, {
	dateStyle: "medium",
	timeStyle: "short",
});
const dateLabel = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	timeZone: "UTC",
});
const hourLabel = new Intl.DateTimeFormat(undefined, {
	hour: "numeric",
	timeZone: "UTC",
});
const money = (cost: number | null) => (cost === null ? "—" : usd.format(cost));
const percent = (share: number) =>
	new Intl.NumberFormat(undefined, {
		style: "percent",
		maximumFractionDigits: 1,
	}).format(share);

function totals(groups: AgentUsage["groups"]) {
	let runs = 0;
	let priced = 0;
	let cost = 0;
	let input = 0;
	let output = 0;
	let cached = 0;
	let cacheEligibleInput = 0;
	let measured = false;
	for (const row of groups) {
		runs += row.runs;
		if (row.costUsd !== null) {
			priced += row.runs;
			cost += row.costUsd;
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
		tokens: measured ? input + output : null,
		cachedShare: cacheEligibleInput > 0 ? cached / cacheEligibleInput : null,
	};
}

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
	const [mode, setMode] = useState<Mode>("Cost");
	const [period, setPeriod] = useState(defaultPeriod);
	const context = useOsOperationalContext();
	const permissions = context.data?.authority.permissions ?? [];
	const canRead = permissions.includes("billing:read");
	const usage = useQuery({
		...osQuery.billing.getAgentUsage.queryOptions({ input: { period } }),
		enabled: canRead,
	});
	return (
		<div className="grid min-w-0 gap-5">
			<PageHeader>
				<PageHeading>
					<PageTitle>Usage</PageTitle>
				</PageHeading>
				{canRead && (
					<PageActions className="flex flex-wrap gap-2">
						<div role="group" aria-label="Usage metric" className="flex gap-1">
							{modes.map((value) => (
								<Button
									key={value}
									size="sm"
									variant={mode === value ? "secondary" : "ghost"}
									aria-pressed={mode === value}
									onClick={() => setMode(value)}
								>
									{value}
								</Button>
							))}
						</div>
						{mode !== "Limits" && (
							<div
								role="group"
								aria-label="Usage period"
								className="flex gap-1"
							>
								{AgentUsagePeriodSchema.options.map((value) => (
									<Button
										key={value}
										size="sm"
										variant={period === value ? "secondary" : "ghost"}
										aria-pressed={period === value}
										onClick={() => setPeriod(value)}
									>
										{value}
									</Button>
								))}
							</div>
						)}
					</PageActions>
				)}
			</PageHeader>
			{context.isPending ? (
				<AppLoading />
			) : context.isError ? (
				<LoadError
					title="Usage is unavailable"
					error={context.error}
					onRetry={() => void context.refetch()}
				/>
			) : !canRead ? (
				<RestrictedNotice
					title="You don’t have access to usage"
					description="Ask an organization owner for help."
				/>
			) : usage.isPending ? (
				<AppLoading />
			) : usage.isError ? (
				<LoadError
					title="Usage could not be loaded"
					error={usage.error}
					onRetry={() => void usage.refetch()}
				/>
			) : mode === "Limits" ? (
				<PlanLimits usage={usage.data} />
			) : (
				<UsageMetrics
					key={period}
					usage={usage.data}
					mode={mode}
					hourly={period === "24h"}
				/>
			)}
			{permissions.includes("billing:manage") && (
				<Link href="/admin/billing">Billing settings and invoices</Link>
			)}
		</div>
	);
}

function UsageMetrics({
	usage,
	mode,
	hourly,
}: {
	usage: AgentUsage;
	mode: "Cost" | "Tokens";
	hourly: boolean;
}) {
	const [detail, setDetail] = useState<
		{ model: string | null } | "unpriced" | null
	>(null);
	const { theme } = useTheme();
	const summary = totals(usage.groups);
	const showCost = mode === "Cost";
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
		]),
	).sort();
	const colors = new Map(
		series.map((name, index) => [
			name,
			ChartPalette.categorical(index, theme === "dark"),
		]),
	);
	const buckets = new Map<string, Map<string, number>>();
	const step = hourly ? 3_600_000 : 86_400_000;
	for (
		let ms = Math.floor(Date.parse(usage.from) / step) * step;
		ms < Date.parse(usage.to);
		ms += step
	) {
		buckets.set(
			new Date(ms).toISOString().slice(0, hourly ? 13 : 10),
			new Map(),
		);
	}
	for (const row of usage.groups) {
		const bucket = buckets.get(row.bucket);
		if (!bucket) continue;
		const provider = providerName(row.harness);
		const value = showCost ? row.costUsd : (row.input ?? 0) + (row.output ?? 0);
		if (value !== null)
			bucket.set(provider, (bucket.get(provider) ?? 0) + value);
	}
	if (showCost && usdPerCredit !== null) {
		for (const row of usage.credits)
			buckets.get(row.bucket)?.set(creditsName, row.credits * usdPerCredit);
	}
	const shares = new Map<string, number>();
	const bars = Array.from(buckets, ([bucket, values]) => {
		let sum = 0;
		for (const [provider, value] of values) {
			shares.set(provider, (shares.get(provider) ?? 0) + value);
			sum += value;
		}
		return { bucket, values, sum };
	});
	const max = Math.max(0, ...bars.map((bar) => bar.sum));
	const total = bars.reduce((sum, bar) => sum + bar.sum, 0);
	const describeValue = (value: number) =>
		showCost ? usd.format(value) : formatCount(value);
	const label = (bucket: string) =>
		hourly
			? hourLabel.format(new Date(bucket + ":00:00Z"))
			: dateLabel.format(new Date(bucket + "T00:00:00Z"));
	const unpriced = summary.runs - summary.priced;
	return (
		<>
			<section
				aria-label={showCost ? "Cost estimate" : "Measured tokens"}
				className="grid min-w-0 gap-3"
			>
				<div className="flex flex-wrap items-baseline gap-x-3">
					<p className="text-4xl font-semibold tabular-nums">
						{showCost
							? money(totalCost)
							: summary.tokens === null
								? "—"
								: formatCount(summary.tokens)}
					</p>
					<span className="text-sm text-kumo-subtle">
						{showCost ? "estimate" : "measured tokens"}
					</span>
					{summary.runs > 0 && (
						<Button
							variant="ghost"
							size="sm"
							disabled={unpriced === 0}
							onClick={() => setDetail("unpriced")}
						>
							{percent(unpriced / summary.runs)} of runs unpriced
						</Button>
					)}
				</div>
				{showCost && (
					<p className="text-sm text-kumo-subtle">
						Agent runs {money(summary.cost)}
						{creditCount > 0 && (
							<>
								{" "}
								· {creditsName} {formatCount(creditCount)}{" "}
								{creditCost === null
									? "(USD estimate unavailable)"
									: `(${money(creditCost)} estimated)`}
							</>
						)}
					</p>
				)}
				{max > 0 ? (
					<figure
						aria-label={`${mode} by provider and ${hourly ? "hour" : "day"} (UTC)`}
					>
						<div
							className="flex h-40 items-stretch gap-px border-b border-kumo-hairline pt-1 sm:gap-1"
							role="list"
						>
							{bars.map(({ bucket, values, sum }) => (
								<div
									key={bucket}
									role="listitem"
									className="flex min-w-0 flex-1 items-end"
									title={[
										label(bucket),
										...Array.from(
											values,
											([name, value]) => `${name} ${describeValue(value)}`,
										),
									].join(" · ")}
									aria-label={`${label(bucket)}, ${describeValue(sum)}`}
								>
									<div
										className="flex w-full flex-col-reverse overflow-hidden rounded-t-sm"
										style={{ height: `${(100 * sum) / max}%` }}
									>
										{series.map((name) => {
											const value = values.get(name) ?? 0;
											return (
												value > 0 && (
													<div
														key={name}
														style={{
															backgroundColor: colors.get(name),
															height: `${(100 * value) / sum}%`,
														}}
													/>
												)
											);
										})}
									</div>
								</div>
							))}
						</div>
						<figcaption className="flex justify-between pt-2 text-xs text-kumo-subtle">
							<span>{label(bars[0]!.bucket)}</span>
							<span>UTC</span>
							<span>{label(bars.at(-1)!.bucket)}</span>
						</figcaption>
					</figure>
				) : (
					<p className="border-y border-kumo-hairline py-5 text-sm text-kumo-subtle">
						No {showCost ? "priced usage" : "measured tokens"} in this period.
					</p>
				)}
			</section>
			{total > 0 && (
				<section aria-label="Usage share by provider" className="grid gap-2">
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
					<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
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
										{percent((shares.get(name) ?? 0) / total)}
									</span>
								</li>
							))}
					</ul>
				</section>
			)}
			{models.length > 0 && (
				<div
					className="min-w-0 overflow-x-auto"
					role="region"
					aria-label="Usage by model"
					tabIndex={0}
				>
					<table className="w-full border-collapse text-sm tabular-nums">
						<thead className="text-kumo-subtle">
							<tr>
								{[
									"Model",
									"Runs",
									"Tokens",
									"Cached %",
									"Cost",
									"Cost per run",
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
										<button
											type="button"
											className="cursor-pointer break-all text-left hover:underline"
											onClick={(event) => {
												event.stopPropagation();
												setDetail({ model: row.model });
											}}
										>
											{row.model ?? "Unknown model"}
										</button>
									</th>
									<td className="px-2 text-right">{formatCount(row.runs)}</td>
									<td className="px-2 text-right">
										{row.tokens === null ? "—" : formatCount(row.tokens)}
									</td>
									<td className="px-2 text-right">
										{row.cachedShare === null ? "—" : percent(row.cachedShare)}
									</td>
									<td className="px-2 text-right">{money(row.cost)}</td>
									<td className="px-2 text-right">
										{money(row.cost === null ? null : row.cost / row.priced)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{usage.overEstimate.length > 0 && (
				<section aria-label="Over estimate">
					<h2 className="font-semibold">Over estimate</h2>
					<ul className="divide-y divide-kumo-hairline text-sm">
						{usage.overEstimate.map((row) => (
							<li
								key={row.workItemId}
								className="flex flex-wrap justify-between gap-2 py-2"
							>
								<WorkLink id={row.workItemId} />
								<span>
									{money(row.actualUsd)} used · {money(row.expectedUsd)}{" "}
									estimated
								</span>
							</li>
						))}
					</ul>
				</section>
			)}
			<Dialog
				open={detail !== null}
				onOpenChange={(open) => {
					if (!open) setDetail(null);
				}}
			>
				<DialogContent showCloseButton>
					<DialogHeader>
						<DialogTitle>
							{model ? (model.model ?? "Unknown model") : "Unpriced runs"}
						</DialogTitle>
						<DialogDescription>
							{model
								? `${formatCount(model.runs)} runs · ${model.runs - model.priced} unpriced`
								: `Showing ${usage.unpriced.length} of ${formatCount(unpriced)} unpriced runs.`}
						</DialogDescription>
					</DialogHeader>
					<div className="min-h-0 overflow-y-auto">
						{model ? (
							<ModelBreakdown rows={model.rows} />
						) : (
							<ul className="divide-y divide-kumo-hairline text-sm">
								{usage.unpriced.map((row) => (
									<li key={row.attemptId} className="grid gap-1 py-2">
										<span>
											{providerName(row.harness)} ·{" "}
											{row.model ?? "Unknown model"}
										</span>
										<span className="text-kumo-subtle">
											{dateTime.format(new Date(row.startedAt))} ·{" "}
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

function ModelBreakdown({ rows }: { rows: AgentUsage["groups"] }) {
	const basisLabels: Record<string, string> = {
		metered_rate: "Metered estimate",
		subscription_share: "Subscription estimate",
	};
	return (
		<ul className="divide-y divide-kumo-hairline text-sm">
			{Array.from(
				groupBy(rows, (row) => providerName(row.harness)),
				([provider, groups]) => {
					const model = totals(groups);
					return (
						<li key={provider} className="grid gap-1 py-3">
							<strong>{provider}</strong>
							<span>
								{formatCount(model.runs)} runs · {money(model.cost)}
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
										{basis && `· ${money(totals(group).cost)}`}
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

function PlanLimits({ usage }: { usage: AgentUsage }) {
	return (
		<section aria-label="Plan limits" className="divide-y divide-kumo-hairline">
			{plans.map(([name, ...keys]) => {
				const reading = keys
					.flatMap((key) => usage.limits[key] ?? [])
					.sort((a, b) => b.observedAt - a.observedAt)[0];
				return (
					<div key={name} className="grid gap-2 py-4 sm:grid-cols-[10rem_1fr]">
						<h2 className="text-sm font-semibold">{name}</h2>
						<div className="grid min-w-0 gap-3 text-sm">
							{reading ? (
								<>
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
															: `${percent(usedPercent / 100)} used`}
													</span>
													<span className="text-kumo-subtle">
														{resetAt
															? `${resetAt >= Date.parse(usage.to) ? "Resets" : "Reset"} ${dateTime.format(resetAt)}`
															: "Reset time unavailable"}
													</span>
												</div>
												{usedPercent !== undefined && (
													<div
														className="relative my-1 h-2 rounded-full bg-kumo-recessed"
														role="img"
														aria-label={`${percent(usedPercent / 100)} used${pace === null ? "" : `, even pace ${percent(pace)}`}`}
													>
														<div
															className="h-full rounded-full bg-kumo-brand"
															style={{ width: `${usedPercent}%` }}
														/>
														{pace !== null && (
															<span
																title={`Even pace ${percent(pace)}`}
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
									<span className="text-xs text-kumo-subtle">
										Read {dateTime.format(reading.observedAt)}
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
