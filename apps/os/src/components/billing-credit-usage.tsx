import { creditPeriodLabel, formatResetDate } from "@/lib/credit-period";
import { absoluteTime, formatDateTime, relativeTime } from "@/lib/time";
import {
	CREDIT_VALUE_EUR_MICROS,
	monthlyAllowanceCredits,
} from "@tedix/api-contract/utils/credit-pricing";
import { Warning } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { BillingCard } from "@/components/billing-card";
import { Link } from "@/components/kumo/link";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Meter } from "@/components/kumo/meter";
import { Text } from "@/components/kumo/text";
import {
	allowanceUsage,
	availableCredits,
	creditsLeft,
	creditsPaused,
	creditsTooLowForReply,
	latestCreditNotice,
	spendableCredits,
} from "@/lib/billing-credits";
import { formatBillingAmount } from "@/lib/billing-price";
import { PLAN_ENDED_TITLE } from "@/lib/plan-ended";
import { settingsPagePath } from "@/lib/os-settings-pages";
import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { formatCount, formatCredits } from "@/lib/format";

/** Where an owner can add credits; absent for someone who cannot manage billing. */
export type AddCredits = (section: "credit-packs" | "limits" | "plan") => void;

/** "15,000 credits included each month", or that the plan has none. */
export function includedCreditsLabel(credits: number): string {
	return credits === 0
		? "No AI credits included"
		: `${formatCredits(credits)} included each month`;
}

/**
 * No credits left to spend, or too few to start a chat reply: what stopped,
 * what renews, and how to continue.
 */
export function CreditsPausedAlert({
	overview: { account, plan, credits },
	onAddCredits,
}: {
	overview: Pick<BillingOverview, "account" | "plan" | "credits">;
	onAddCredits?: AddCredits;
}) {
	const tooLow = creditsTooLowForReply(credits);
	if (
		(!creditsPaused(credits) && !tooLow) ||
		Date.parse(credits.periodEnd) <= Date.now()
	)
		return null;
	const left = availableCredits(credits);
	const trial = account.status === "trial";
	const noneIncluded = credits.includedCredits === 0;
	const { enabled, monthlyCapMicros } = credits.payAsYouGo;
	const limit =
		enabled && monthlyCapMicros !== null
			? formatBillingAmount(monthlyCapMicros, "eur")
			: null;
	// Without an active plan, buying credits is refused and would not help.
	if (noneIncluded && !trial && account.status !== "active") return null;
	const alternative = enabled
		? "raise your pay-as-you-go limit"
		: "turn on pay-as-you-go";
	const ways = `buy a credit pack${trial ? "" : `, ${alternative}`} or use your organization's own API key`;
	return (
		<Alert
			variant="destructive"
			data-credit-notice={tooLow ? "too-low" : "paused"}
			action={
				onAddCredits && (
					<>
						<Button size="sm" onClick={() => onAddCredits("credit-packs")}>
							Buy credits
						</Button>
						<Button
							size="sm"
							variant="outline"
							onClick={() => onAddCredits(trial ? "plan" : "limits")}
						>
							{trial ? "Compare plans" : "Pay-as-you-go"}
						</Button>
						<Button
							size="sm"
							variant="outline"
							onClick={() =>
								window.location.assign(`${settingsPagePath("models")}?add=key`)
							}
						>
							Use your own API key
						</Button>
					</>
				)
			}
		>
			<Warning aria-hidden />
			<AlertTitle>
				{tooLow
					? "Too few credits left to start a reply"
					: noneIncluded
						? limit
							? "Pay-as-you-go limit reached"
							: "Add credits to use AI"
						: trial
							? "Your trial credits are used up"
							: "Your organization is out of credits"}
			</AlertTitle>
			<AlertDescription>
				{tooLow
					? `The latest chat reply needed at least ${formatCredits(credits.replyCredits ?? 0)} to start, and ${formatCredits(left)} ${left === 1 ? "is" : "are"} left. To continue, ${ways}.`
					: noneIncluded && limit
						? `The monthly pay-as-you-go limit of ${limit} is reached, so AI chat and other work that uses credits is stopped. The limit starts again on ${formatResetDate(credits.periodEnd, true)}. To continue now, ${ways}.`
						: noneIncluded
							? `The ${plan.name} plan includes no AI credits, so AI chat and other work that uses credits is stopped. To continue, ${ways}.`
							: trial
								? `New work that uses credits has stopped. Trial credits do not renew. To continue, ${ways}.`
								: `New work that uses credits has stopped until your included credits renew on ${formatResetDate(credits.periodEnd)}. To continue now, ${ways}.`}
				{trial &&
					" Unused trial credits end when a paid plan starts. A plan with no included AI credits still needs one of these."}
			</AlertDescription>
		</Alert>
	);
}

/** What a plan's end stops, and what it leaves; the same before and after. */
export const PLAN_END_STOPS =
	"AI chat, tool runs and adding tedis, also with your own API key.";
export const PLAN_END_KEEPS =
	"signing in, opening and editing files and tasks, reading past chats, and downloading invoices.";

/**
 * After a subscription ended: what stopped, what still works, and that no free
 * credits come back.
 */
export function PlanEndedAlert({
	overview: { account, credits },
	onAddCredits,
}: {
	overview: Pick<BillingOverview, "account" | "credits">;
	onAddCredits?: AddCredits;
}) {
	if (account.status !== "cancelled") return null;
	const { packs } = creditsLeft(credits);
	return (
		<Alert
			variant="warning"
			data-plan-ended
			action={
				onAddCredits && (
					<Button size="sm" onClick={() => onAddCredits("plan")}>
						Choose a plan
					</Button>
				)
			}
		>
			<Warning aria-hidden />
			<AlertTitle>{PLAN_ENDED_TITLE}</AlertTitle>
			<AlertDescription>
				<span className="block">
					Stopped until you choose a plan: {PLAN_END_STOPS}
				</span>
				<span className="mt-1 block">
					Still works, with no end date: {PLAN_END_KEEPS}
				</span>
				<span className="mt-1 block">
					No credits are included now. Trial credits are given once and do not
					come back.
				</span>
				{packs > 0 && (
					<span className="mt-1 block">
						You keep {formatCredits(packs)} from credit packs. They work again
						when you choose a plan, until each pack expires.
					</span>
				)}
			</AlertDescription>
		</Alert>
	);
}

/** The plain-English notice for the highest threshold reached this month. */
function CreditNoticeAlert({
	overview,
	onAddCredits,
}: {
	overview: BillingOverview;
	onAddCredits?: AddCredits;
}) {
	const { account, credits } = overview;
	if (creditsPaused(credits) || creditsTooLowForReply(credits))
		return (
			<CreditsPausedAlert overview={overview} onAddCredits={onAddCredits} />
		);
	const notice = latestCreditNotice(credits);
	if (!notice || Date.parse(credits.periodEnd) <= Date.now()) return null;
	// A plan without included credits is measured against its pay-as-you-go limit.
	if (credits.includedCredits === 0) {
		const { enabled, monthlyCapMicros } = credits.payAsYouGo;
		if (!enabled || monthlyCapMicros === null) return null;
		return (
			<Alert variant="warning" data-credit-notice={notice.threshold}>
				<AlertTitle>
					{notice.threshold}% of the{" "}
					{formatBillingAmount(monthlyCapMicros, "eur")} pay-as-you-go limit is
					used
				</AlertTitle>
			</Alert>
		);
	}
	if (notice.threshold === 100) {
		return (
			<Alert variant="warning" data-credit-notice="100">
				<Warning aria-hidden />
				<AlertTitle>
					{account.status === "trial"
						? "All trial credits are used"
						: "All included credits are used"}
				</AlertTitle>
				<AlertDescription>
					Work continues on your top-up credits
					{credits.payAsYouGo.enabled ? " and then pay-as-you-go" : ""}. When
					those run out, new work stops
					{account.status === "trial"
						? ""
						: ` until ${formatResetDate(credits.periodEnd)}`}
					.
				</AlertDescription>
			</Alert>
		);
	}
	return (
		<Alert variant="warning" data-credit-notice="80">
			<AlertTitle>
				More than 80% of{" "}
				{account.status === "trial"
					? "your trial credits"
					: "this month's included credits"}{" "}
				are used
			</AlertTitle>
		</Alert>
	);
}

/** Why no credit can be used now, however many are left; null when they can. */
function spendingStopped({
	account: { status },
	admission: { blockingReason },
}: BillingOverview): string | null {
	if (status === "cancelled") return "Choose a plan to use credits again.";
	if (status === "past_due")
		return "Credits work again once the overdue payment is made.";
	if (status === "suspended")
		return "This account is suspended, so credits cannot be used.";
	if (blockingReason !== "billing_period_inactive") return null;
	return status === "trial"
		? "The trial has ended. Choose a plan to use credits again."
		: "The billing period has ended. Credits work again when it renews.";
}

const BILLING_STATUS = {
	trial: "Trial",
	active: null,
	past_due: "Payment overdue",
	cancelled: "Cancelled",
	suspended: "Suspended",
} as const;

export function BillingCreditUsage({
	overview,
	onAddCredits,
	onRefreshEstimates,
	refreshingEstimates = false,
}: {
	overview: BillingOverview;
	onAddCredits?: AddCredits;
	onRefreshEstimates?: () => void;
	refreshingEstimates?: boolean;
}) {
	const { account, credits } = overview;
	const periodEnd =
		account.status === "trial" ? account.periodEnd : credits.periodEnd;
	const usage = allowanceUsage(credits);
	const noneIncluded = credits.includedCredits === 0;
	const left = creditsLeft(credits);
	const setAside = credits.setAsideCredits > 0;
	const status =
		BILLING_STATUS[account.status] ??
		(creditsPaused(credits)
			? noneIncluded
				? "No credits"
				: "Limit reached"
			: null);
	const used = formatCount(credits.usedCredits);
	const allowanceCredits = monthlyAllowanceCredits(credits);
	const allowance = formatCredits(allowanceCredits);
	const trial = account.status === "trial";
	const ended = account.status === "cancelled";
	const { payAsYouGo } = credits;
	const stopped = spendingStopped(overview);
	const spendable = spendableCredits(credits, stopped !== null);
	// The alert below already offers these ways to add credits.
	const blocked = creditsPaused(credits) || creditsTooLowForReply(credits);
	const creditValue = formatBillingAmount(
		credits.usedCredits * CREDIT_VALUE_EUR_MICROS,
		"eur",
	);
	const creditRate = formatBillingAmount(CREDIT_VALUE_EUR_MICROS, "eur");
	return (
		<BillingCard
			title={
				trial ? "Trial credit balance" : "Credit balance this billing period"
			}
			bodyClassName="grid gap-3"
		>
			{status && (
				<Badge
					className="justify-self-start"
					variant={account.status === "trial" ? "secondary" : "error"}
				>
					{status}
				</Badge>
			)}
			<div className="flex min-w-0 flex-wrap items-end justify-between gap-3">
				<div className="grid min-w-0 gap-1" data-credits-available>
					<Text as="span" role="label" tone="secondary" weight="medium">
						Available to use now
					</Text>
					<Text
						as="span"
						role="metric"
						weight="semibold"
						tone="strong"
						className="tabular-nums"
					>
						{formatCredits(spendable.total)}
					</Text>
					<Text as="span" tone="secondary">
						{stopped ??
							`Used in this order: ${trial ? "trial credits" : "plan"}, credit packs, then pay-as-you-go.`}
					</Text>
				</div>
				{onAddCredits && !stopped && !blocked && (
					<div className="flex flex-wrap gap-2">
						<Button
							size="sm"
							variant="outline"
							onClick={() => onAddCredits("credit-packs")}
						>
							Buy credits
						</Button>
						{!trial && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => onAddCredits("limits")}
							>
								Change limits
							</Button>
						)}
					</div>
				)}
			</div>
			<MetricGrid appearance="bounded" columns={3}>
				<MetricItem
					emphasis="dialog"
					label={trial ? "Left from trial" : "Left from plan"}
					value={formatCredits(left.plan)}
					description={
						ended
							? PLAN_ENDED_TITLE
							: noneIncluded
								? "None included in your plan"
								: creditPeriodLabel(
										periodEnd,
										account.status,
										account.accessEndsAt,
									)
					}
				/>
				<MetricItem
					emphasis="dialog"
					label="Left in credit packs"
					value={formatCredits(left.packs)}
				/>
				<MetricItem
					emphasis="dialog"
					label={payAsYouGo.enabled ? "Left in pay-as-you-go" : "Pay-as-you-go"}
					value={
						payAsYouGo.enabled ? formatCredits(spendable.payAsYouGo) : "Off"
					}
					description={
						payAsYouGo.enabled || payAsYouGo.spentMicros > 0
							? `${formatBillingAmount(payAsYouGo.spentMicros, "eur")}${
									payAsYouGo.monthlyCapMicros !== null
										? ` of the ${formatBillingAmount(payAsYouGo.monthlyCapMicros, "eur")} limit`
										: ""
								} spent this period`
							: "Nothing is charged beyond your plan and packs"
					}
				/>
			</MetricGrid>
			<div className="grid min-w-0 gap-1.5">
				<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
					<Text as="span" weight="medium" className="tabular-nums">
						{allowanceCredits > 0
							? `${used} of ${allowance} used (${usage.label})`
							: `${formatCredits(credits.usedCredits)} used`}
					</Text>
					{setAside && (
						<Text as="span" role="label" tone="secondary">
							{formatCredits(credits.setAsideCredits)} set aside for work in
							progress; unused credits come back
						</Text>
					)}
				</div>
				{allowanceCredits > 0 && (
					<Meter
						label={`${used} of ${allowance} used (${usage.label})`}
						hideLabel
						showValue={false}
						value={usage.percent}
						getAriaValueText={() => usage.label}
					/>
				)}
				{!noneIncluded && allowanceCredits > credits.includedCredits && (
					<Text as="span" role="label" tone="secondary">
						This total includes {trial ? "trial" : "plan"} credits and credit
						packs.
					</Text>
				)}
			</div>
			<p className="type-tedix-caption text-kumo-subtle">
				Credit value used {trial ? "during this trial" : "this billing period"}:{" "}
				{creditValue} (EUR), at {creditRate} per credit. This counts every
				credit used, also the ones your {trial ? "trial" : "plan"} includes.
				{!!credits.estimatedAiCredits && (
					<>
						{" "}
						This includes an estimate of{" "}
						{formatCredits(credits.estimatedAiCredits)} for recent AI calls.
						Your balance may change when the provider confirms the cost.
					</>
				)}
			</p>
			{onRefreshEstimates && credits.pendingAiEstimates !== undefined && (
				<PendingAiEstimates
					credits={credits}
					onRefresh={onRefreshEstimates}
					refreshing={refreshingEstimates}
				/>
			)}
			{account.status === "trial" && account.billingMode === "trial" && (
				<div className="space-y-1 type-tedix-body">
					{Date.parse(periodEnd) > Date.now() && (
						<p>
							When trial and pack credits run out, new chat replies and other
							work that uses credits pause. To keep going during the trial,{" "}
							{onAddCredits ? (
								<Link variant="prose" href="/admin/billing?tab=credit-packs">
									buy a credit pack
								</Link>
							) : (
								"ask an owner to buy a credit pack"
							)}
							.
						</p>
					)}
					<p>
						After your trial ends on {formatResetDate(periodEnd)}, you need to{" "}
						{onAddCredits ? (
							<Link variant="prose" href="/admin/billing?tab=plan">
								choose a plan
							</Link>
						) : (
							"ask an owner to choose a plan"
						)}{" "}
						to keep using AI chat and tool runs, even with pack credits left. AI
						replies still need a source of credits or your organization's own
						API key. The trial ends without a charge. Your files and past chats
						stay.
					</p>
				</div>
			)}
			<PlanEndedAlert overview={overview} onAddCredits={onAddCredits} />
			<CreditNoticeAlert overview={overview} onAddCredits={onAddCredits} />
		</BillingCard>
	);
}

function PendingAiEstimates({
	credits,
	onRefresh,
	refreshing,
}: {
	credits: BillingOverview["credits"];
	onRefresh: () => void;
	refreshing: boolean;
}) {
	const pending = credits.pendingAiEstimates;
	return (
		<section
			className="grid gap-2 border-t border-kumo-line pt-3"
			aria-label="Pending AI estimates"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h3 className="type-tedix-label">Pending AI estimates</h3>
				<Button
					size="sm"
					variant="outline"
					onClick={onRefresh}
					disabled={refreshing}
				>
					{refreshing ? "Checking estimates…" : "Refresh estimates"}
				</Button>
			</div>
			<p className="type-tedix-caption text-kumo-subtle">
				Overview counts credits for the billing period, including estimates from
				finished calls while their final cost is being confirmed. Details shows
				recorded usage for the date range you select. An unpriced entry in
				Details doesn’t tell you whether credits are pending.
			</p>
			<div aria-live="polite" className="grid gap-2 type-tedix-body">
				{!pending ? (
					<p>
						Pending estimate details are unavailable. Refresh to check again.
					</p>
				) : pending.items.length === 0 ? (
					<p>No pending AI estimates for this billing period.</p>
				) : (
					<>
						<ul className="grid gap-1">
							{pending.items.map(
								({ credits, reportedAt, workItemId }, index) => (
									<li key={index}>
										{formatCredits(credits)} estimated · Reported{" "}
										<time
											dateTime={reportedAt}
											title={absoluteTime(reportedAt)}
										>
											{relativeTime(reportedAt)}
										</time>
										{" · "}
										{workItemId ? (
											<Link
												variant="prose"
												href={`/work/items/${encodeURIComponent(workItemId)}`}
											>
												Work {workItemId.slice(0, 8)}
											</Link>
										) : (
											"No verified Work reference"
										)}
									</li>
								),
							)}
						</ul>
						{pending.hasMore && (
							<p>
								Showing the oldest estimates. Credits used includes the full
								estimate.
							</p>
						)}
					</>
				)}
			</div>
		</section>
	);
}
