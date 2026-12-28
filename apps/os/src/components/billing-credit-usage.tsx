import { formatDateTime } from "@/lib/time";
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
import {
	allowanceUsage,
	availableCredits,
	creditsLeft,
	creditsPaused,
	creditsTooLowForReply,
	latestCreditNotice,
} from "@/lib/billing-credits";
import { formatBillingAmount } from "@/lib/billing-price";
import { PLAN_ENDED_TITLE } from "@/lib/plan-ended";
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
	const payAsYouGo = credits.payAsYouGo.enabled
		? "raise your pay-as-you-go limit"
		: "turn on pay-as-you-go";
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
						{!trial && (
							<Button
								size="sm"
								variant="outline"
								onClick={() => onAddCredits("limits")}
							>
								Pay-as-you-go
							</Button>
						)}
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
					? `The latest chat reply needed at least ${formatCredits(credits.replyCredits ?? 0)} to start, and ${formatCredits(left)} ${left === 1 ? "is" : "are"} left. To continue, buy a credit pack${trial ? "" : ` or ${payAsYouGo}`}. You can also add your organization's own API key on Settings > Providers, or turn Tedix credits off there so chat uses Claude Code on your own computer. A new chat can need fewer credits than a long one.`
					: noneIncluded && limit
						? `The monthly pay-as-you-go limit of ${limit} is reached, so AI chat and other work that uses credits is stopped. The limit starts again on ${formatResetDate(credits.periodEnd, true)}. To continue now, ${payAsYouGo} or buy a credit pack. You can also add your organization's own API key on Settings > Providers.`
						: noneIncluded
							? `The ${plan.name} plan includes no AI credits, so AI chat and other work that uses credits is stopped. To continue, buy a credit pack${trial ? "" : ` or ${payAsYouGo}`}. You can also add your organization's own API key on Settings > Providers.`
							: trial
								? "New work that uses credits has stopped. Trial credits do not renew. To continue, buy a credit pack."
								: `New work that uses credits has stopped until your included credits renew on ${formatResetDate(credits.periodEnd)}. To continue now, buy a credit pack or ${payAsYouGo}.`}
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
				<AlertTitle>All included credits are used</AlertTitle>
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
			<AlertTitle>80% of included credits are used</AlertTitle>
		</Alert>
	);
}

export function formatResetDate(periodEnd: string, year = false): string {
	return formatDateTime(new Date(periodEnd), {
		month: "long",
		...(year ? { year: "numeric" } : {}),
		day: "numeric",
		timeZone: "UTC",
	});
}

export function creditPeriodLabel(
	end: string,
	status?: BillingOverview["account"]["status"],
	accessEndsAt?: string | null,
): string {
	if (Date.parse(end) <= Date.now())
		return `Period ended ${formatResetDate(end, true)}`;
	if (status === "trial") return `Trial ends ${formatResetDate(end)}`;
	if (accessEndsAt && Date.parse(accessEndsAt) <= Date.parse(end))
		return `Ends ${formatResetDate(accessEndsAt, true)}`;
	const label = status === "cancelled" ? "Period ends" : "Renews";
	return `${label} ${formatResetDate(end, true)}`;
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
}: {
	overview: BillingOverview;
	onAddCredits?: AddCredits;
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
			<MetricGrid appearance="bounded" columns={setAside ? 5 : 4}>
				<MetricItem
					emphasis="dialog"
					label="Credits used"
					value={used}
					description={
						allowanceCredits > 0 && `of ${allowance} (${usage.label})`
					}
				/>
				{setAside && (
					<MetricItem
						emphasis="dialog"
						label="Set aside"
						value={formatCredits(credits.setAsideCredits)}
						description="For work in progress; unused credits come back"
					/>
				)}
				<MetricItem
					emphasis="dialog"
					label={trial ? "Left from trial" : "Left from plan"}
					value={formatCredits(left.plan)}
					description={
						account.status === "cancelled"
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
					label="Credit pack balance"
					value={formatCredits(left.packs)}
				/>
				<MetricItem
					emphasis="dialog"
					label="Pay-as-you-go this period (EUR)"
					value={formatBillingAmount(credits.payAsYouGo.spentMicros, "eur")}
					description={credits.payAsYouGo.enabled ? "On" : "Off"}
				/>
			</MetricGrid>
			{allowanceCredits > 0 && (
				<Meter
					label={`${used} of ${allowance} used (${usage.label})`}
					hideLabel
					showValue={false}
					value={usage.percent}
					getAriaValueText={() => usage.label}
				/>
			)}
			<p className="type-tedix-caption text-kumo-subtle">
				Credit value used {trial ? "during this trial" : "this billing period"}:{" "}
				{creditValue} (EUR), at {creditRate} per credit. This is the value of
				credits used, including any included credits.
			</p>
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
						to keep using AI chat and tool runs, even with pack credits left.
						The trial ends without a charge. Your files and past chats stay.
					</p>
				</div>
			)}
			<PlanEndedAlert overview={overview} onAddCredits={onAddCredits} />
			<CreditNoticeAlert overview={overview} onAddCredits={onAddCredits} />
		</BillingCard>
	);
}
