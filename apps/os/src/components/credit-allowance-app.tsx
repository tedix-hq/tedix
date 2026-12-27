import { useQuery } from "@tanstack/react-query";
import type { CreditAllowance } from "@tedix/api-contract/schemas/billing-credits";
import { creditPeriodLabel } from "@/components/billing-credit-usage";
import { LoadError } from "@/components/kumo/alert";
import { Meter } from "@/components/kumo/meter";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { usagePercent } from "@/lib/billing-credits";
import { formatCredits, useOsFormattingPreferences } from "@/lib/format";
import {
	myCreditsQueryOptions,
	tediCreditsQueryOptions,
} from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

/** "3,760 credits left of 5,000" or, without a cap, "1,240 credits used". */
export function creditAllowanceSummary(allowance: CreditAllowance): string {
	if (allowance.capCredits === null)
		return `${formatCredits(allowance.usedCredits)} used, no monthly cap`;
	return `${formatCredits(allowance.remainingCredits)} left of ${formatCredits(allowance.capCredits)}`;
}

export function creditAllowanceRenewal(allowance: CreditAllowance): string {
	return creditPeriodLabel(allowance.periodEnd, allowance.accountStatus);
}

/** Share of the cap used; null without a cap. */
export function creditAllowancePercent(
	allowance: CreditAllowance,
): number | null {
	return allowance.capCredits === null
		? null
		: usagePercent(allowance.usedCredits, allowance.capCredits);
}

export function CreditAllowanceMeter({
	allowance,
}: {
	allowance: CreditAllowance;
}) {
	useOsFormattingPreferences();
	const percent = creditAllowancePercent(allowance);
	const balance = creditAllowanceSummary(allowance);
	const summary =
		percent === null
			? balance
			: `${formatCredits(allowance.usedCredits)} used · ${balance}`;
	return (
		<div className="grid min-w-0 gap-2 [overflow-wrap:anywhere]">
			<Text>{summary}</Text>
			{percent !== null && (
				<Meter
					hideLabel
					label={summary}
					showValue={false}
					value={percent}
					getAriaValueText={() => summary}
				/>
			)}
			<Text tone="secondary">{creditAllowanceRenewal(allowance)}</Text>
		</div>
	);
}

/**
 * The monthly credit cap of the signed-in member, or of one tedi when
 * `tediId` is set: what is left and when it renews or ends. Needs no billing access.
 */
export function CreditAllowanceApp({ tediId }: { tediId?: string }) {
	const context = useOsOperationalContext();
	const canReadCredits =
		tediId !== undefined || context.data?.panelAccess?.myCredits === true;
	const query = useQuery({
		...(tediId === undefined
			? myCreditsQueryOptions()
			: tediCreditsQueryOptions(tediId)),
		enabled: canReadCredits,
		staleTime: 60_000,
	});
	const code = (query.error as { code?: unknown } | null)?.code;
	if (tediId !== undefined && code === "NOT_FOUND") return null;
	const checkingAccess = tediId === undefined && context.isPending;
	const unavailable =
		!canReadCredits || code === "FORBIDDEN" || code === "NOT_FOUND";
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>
						{tediId === undefined ? "Your credits" : "Monthly credits"}
					</SectionTitle>
					<SectionDescription>
						{tediId === undefined
							? "Credits you can use this month in this organization."
							: "Credits this tedi can use this month."}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{(checkingAccess || (canReadCredits && query.isPending)) && (
				<ListSkeleton rows={1} rowClassName="h-12" />
			)}
			{!checkingAccess && unavailable && (
				<Text tone="secondary">Credits are unavailable for this account.</Text>
			)}
			{!unavailable && query.isError && (
				<LoadError
					title="Credits could not be loaded"
					error={query.error}
					onRetry={() => {
						void query.refetch();
					}}
					retrying={query.isFetching}
				/>
			)}
			{!unavailable && !query.isError && query.data && (
				<CreditAllowanceMeter allowance={query.data} />
			)}
		</PageSection>
	);
}
