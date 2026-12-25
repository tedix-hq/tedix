import type { AgentUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { agentHarnessName as providerName } from "@tedix/api-contract/utils/agent-harness-name";
import {
	formatCount,
	formatPercent,
	formatPercentPoints,
	formatUsd,
	formatUsdMicros,
} from "@/lib/format";
import { formatDateTime } from "@/lib/time";
import { creditsName } from "./data";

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

export function PlanLimits({ usage }: { usage: AgentUsage }) {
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
					Shared account usage
				</h2>
				<p className="type-tedix-body text-kumo-subtle">
					Allowance changes cover the whole account. Differences from Tedix run
					estimates cannot be attributed to a person or a run.
				</p>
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
									? "Difference unavailable"
									: `${formatUsd(movement.unexplainedUsd)} difference`}
								{` · ${formatUsd(movement.observedUsd)} estimated plan use · ${formatUsd(movement.recordedAttemptCostUsd)} on priced Tedix runs`}
								{movement.unpricedAttempts > 0 &&
									` · ${formatCount(movement.unpricedAttempts)} runs without recorded costs`}
								<div className="type-tedix-caption text-kumo-subtle">
									{formatDateTime(movement.from)} to{" "}
									{formatDateTime(movement.to)}
								</div>
							</li>
						))}
					</ul>
				) : (
					<p className="type-tedix-body text-kumo-subtle">
						{usage.planMovement
							? "No comparable plan increases observed in this period."
							: "Plan comparisons unavailable."}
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
			{usage.providerCreditPools?.map((pool) => (
				<div key={pool.id} className="grid gap-2 py-4 sm:grid-cols-[10rem_1fr]">
					<h2 className="type-tedix-section font-semibold">
						{pool.name} credits
					</h2>
					<div className="grid gap-1 type-tedix-body">
						<span>
							{pool.remainingUsd === null
								? "Spendable balance unavailable"
								: `${formatUsd(pool.remainingUsd)} of ${formatUsd(pool.originalUsd)} estimated remaining`}
							{" · "}Expires {formatDateTime(Date.parse(pool.expiresAt))}
						</span>
						{pool.reportedSpentUsd !== undefined && (
							<dl className="grid gap-1">
								{[
									[
										`${pool.name} reported`,
										pool.reportedSpentUsd === null
											? `Nothing read yet this ${pool.budget?.period ?? "day"}`
											: formatUsd(pool.reportedSpentUsd),
									],
									[
										"Tedix measured on runs",
										pool.measuredSpentUsd == null
											? "Unavailable"
											: formatUsd(pool.measuredSpentUsd),
									],
									[
										`Estimate ${pool.name} has not reported yet`,
										pool.unreportedSpentUsd == null
											? "Unavailable"
											: formatUsd(pool.unreportedSpentUsd),
									],
								].map(([label, value]) => (
									<div key={label} className="flex flex-wrap gap-x-2">
										<dt className="text-kumo-subtle">{label}</dt>
										<dd>{value}</dd>
									</div>
								))}
							</dl>
						)}
						{pool.budget && (
							<span>
								{pool.windowSpentUsd === null
									? "Spend estimate unavailable"
									: pool.reportedSpentUsd === undefined
										? `${formatUsd(pool.windowSpentUsd)} estimated spent`
										: `Budget protection cautiously counts ${formatUsd(pool.windowSpentUsd)}`}
								{" · "}
								{formatUsd(pool.budget.usd)} per UTC {pool.budget.period}
								{pool.windowElapsed !== null &&
									` · ${formatPercent(pool.windowElapsed)} of the ${pool.budget.period} elapsed`}
							</span>
						)}
						<span className="type-tedix-caption text-kumo-subtle">
							{pool.asOf
								? `Balance read ${formatDateTime(Date.parse(pool.asOf))}`
								: "No balance reading"}
							{pool.constraint !== "available" && ` · ${pool.constraint}`}
						</span>
					</div>
				</div>
			))}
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
															style={{
																width: `${Math.max(0, Math.min(100, usedPercent))}%`,
															}}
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
