import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import type { CreditAllowance } from "@tedix/api-contract/schemas/billing-credits";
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
import { CreditsLowNotice } from "@/components/credits-low-notice";
import { ListSkeleton } from "@/components/list-skeleton";
import {
	creditAllowancePercent,
	creditAllowanceRenewal,
	creditAllowanceSummary,
} from "@/lib/credit-allowance";
import { formatCredits, useOsFormattingPreferences } from "@/lib/format";
import {
	myCreditsQueryOptions,
	tediCreditsQueryOptions,
} from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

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
						{tediId === undefined
							? germanCopy("Your credits", "Dein Guthaben")
							: germanCopy("Monthly credits", "Monatliches Guthaben")}
					</SectionTitle>
					<SectionDescription>
						{tediId === undefined
							? germanCopy(
									"Your personal monthly limit. The organization’s credit balance still applies.",
									"Dein persönliches Monatslimit. Du kannst höchstens das verfügbare Guthaben deiner Organisation nutzen.",
								)
							: "Credits this tedi can use this month."}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{(checkingAccess || (canReadCredits && query.isPending)) && (
				<ListSkeleton rows={1} rowClassName="h-12" />
			)}
			{!checkingAccess && unavailable && (
				<Text tone="secondary">
					{germanCopy(
						"Credits are unavailable for this account.",
						"Für dieses Konto ist kein Guthaben verfügbar.",
					)}
				</Text>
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
			{tediId === undefined && <CreditsLowNotice />}
			{!unavailable && !query.isError && query.data && (
				<CreditAllowanceMeter allowance={query.data} />
			)}
		</PageSection>
	);
}
