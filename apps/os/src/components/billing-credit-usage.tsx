import { formatDateTime } from "@/lib/time";
import { monthlyAllowanceCredits } from "@tedix/api-contract/utils/credit-pricing";
import { Warning } from "@phosphor-icons/react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { BillingCard } from "@/components/billing-card";
import { MetricGrid, MetricItem } from "@/components/kumo/metric-grid";
import { Meter } from "@/components/kumo/meter";
import { Text } from "@/components/kumo/text";
import {
	type CreditUsage,
	allowanceUsage,
	creditsPaused,
	latestCreditNotice,
} from "@/lib/billing-credits";
import { formatBillingAmount } from "@/lib/billing-price";
import type { BillingOverview } from "@tedix/api-contract/schemas/billing";
import { formatCount, formatCredits } from "@/lib/format";

/** The plain-English notice for the highest threshold reached this month. */
function CreditNoticeAlert({ credits }: { credits: CreditUsage }) {
	const notice = latestCreditNotice(credits);
	const paused = creditsPaused(credits);
	if (Date.parse(credits.periodEnd) <= Date.now()) return null;
	if (paused) {
		return (
			<Alert variant="destructive" data-credit-notice="paused">
				<Warning aria-hidden />
				<AlertTitle>Your organization is out of credits</AlertTitle>
				<AlertDescription>
					New work that uses credits has stopped until your included credits
					renew on {formatResetDate(credits.periodEnd)}. To continue now, buy a
					credit pack or turn on pay-as-you-go.
				</AlertDescription>
			</Alert>
		);
	}
	if (!notice) return null;
	if (notice.threshold === 100) {
		return (
			<Alert variant="warning" data-credit-notice="100">
				<Warning aria-hidden />
				<AlertTitle>All included credits are used</AlertTitle>
				<AlertDescription>
					Work continues on your top-up credits
					{credits.payAsYouGo.enabled ? " and then pay-as-you-go" : ""}. When
					those run out, new work stops until{" "}
					{formatResetDate(credits.periodEnd)}.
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
): string {
	if (Date.parse(end) <= Date.now())
		return `Period ended ${formatResetDate(end, true)}`;
	if (status === "trial") return `Trial ends ${formatResetDate(end)}`;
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
}: {
	overview: BillingOverview;
}) {
	const { account, credits } = overview;
	const periodEnd =
		account.status === "trial" || account.status === "cancelled"
			? account.periodEnd
			: credits.periodEnd;
	const usage = allowanceUsage(credits);
	const status =
		BILLING_STATUS[account.status] ??
		(creditsPaused(credits) ? "Limit reached" : null);
	const used = formatCount(credits.usedCredits);
	const allowance = formatCredits(monthlyAllowanceCredits(credits));
	return (
		<BillingCard title="This month" bodyClassName="grid gap-3">
			{status && (
				<Badge
					className="justify-self-start"
					variant={account.status === "trial" ? "secondary" : "error"}
				>
					{status}
				</Badge>
			)}
			<MetricGrid appearance="bounded" columns={4}>
				<MetricItem
					emphasis="dialog"
					label="Credits used"
					value={used}
					description={`of ${allowance} (${usage.label})`}
				/>
				<MetricItem
					emphasis="dialog"
					label="Left from plan"
					value={formatCredits(credits.remainingIncludedCredits)}
					description={creditPeriodLabel(periodEnd, account.status)}
				/>
				<MetricItem
					emphasis="dialog"
					label="Credit pack balance"
					value={formatCredits(credits.topUpCredits)}
				/>
				<MetricItem
					emphasis="dialog"
					label="Pay-as-you-go"
					value={formatBillingAmount(credits.payAsYouGo.spentMicros, "eur")}
					description={credits.payAsYouGo.enabled ? "On" : "Off"}
				/>
			</MetricGrid>
			<Meter
				label={`${used} of ${allowance} used (${usage.label})`}
				hideLabel
				showValue={false}
				value={usage.percent}
				getAriaValueText={() => usage.label}
			/>
			<CreditNoticeAlert credits={credits} />
		</BillingCard>
	);
}
