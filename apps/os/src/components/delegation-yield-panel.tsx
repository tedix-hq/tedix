import type { DelegationProfile } from "@tedix/api-contract/contracts/earned-delegation";
import { Badge } from "@/components/kumo/badge";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	formatCount,
	formatCurrencyMinorUnits,
	sentenceCase,
	useOsFormattingPreferences,
} from "@/lib/format";

type DelegationYield = DelegationProfile["delegationYield"];

/**
 * Minor units → the currency's own display, never a hardcoded symbol or a
 * blind /100 (JPY has no minor unit, KWD has three). Falls back to naming the
 * unit honestly when the runtime has no data for the code.
 */
export function formatMinorUnits(amount: number, currency: string): string {
	try {
		return formatCurrencyMinorUnits(amount, currency);
	} catch {
		return `${formatCount(amount)} ${currency} minor units`;
	}
}

export function DelegationYieldPanel({
	delegationYield,
}: {
	delegationYield: DelegationYield;
}) {
	useOsFormattingPreferences();
	return (
		<Surface className="grid gap-2 px-3 py-2.5">
			<span className="flex flex-wrap items-center justify-between gap-2">
				<Text as="span" role="body" tone="strong" weight="medium">
					Verified value per owner review hour
				</Text>
				<Badge variant="outline">
					{sentenceCase(delegationYield.measurementStatus)}
				</Badge>
			</span>
			{delegationYield.valueByCurrency.length === 0 ? (
				<Text as="span" role="label" tone="secondary">
					Not measured yet — certification must record organizational value and
					owner review time before a yield exists.
				</Text>
			) : (
				<ul className="m-0 grid list-none gap-1 p-0">
					{delegationYield.valueByCurrency.map((value) => (
						<Text as="li" role="label" tone="secondary" key={value.currency}>
							<span className="font-medium text-kumo-strong tabular-nums">
								{value.valuePerOwnerReviewHourMinorUnits === null
									? "Rate withheld until the cohort completes"
									: `${formatMinorUnits(
											value.valuePerOwnerReviewHourMinorUnits,
											value.currency,
										)}/h`}
							</span>
							{" · "}
							{formatMinorUnits(
								value.verifiedValueMinorUnits,
								value.currency,
							)}{" "}
							across {formatCount(value.ownerReviewMinutes)} review min
						</Text>
					))}
				</ul>
			)}
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatCount(delegationYield.valueCertifiedOpportunities)}/
				{formatCount(delegationYield.issuedOpportunities)} issued Work Items
				value-certified · {formatCount(delegationYield.reviewedOpportunities)}{" "}
				reviewed · {formatCount(delegationYield.observedOpportunities)}{" "}
				canonical eval runs · provisional
				{delegationYield.truncated ? " · only part of the record shown" : ""}
			</Text>
			{delegationYield.limitations.length > 0 && (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Metric limitations
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<ul className="m-0 mt-1.5 list-disc pl-4">
							{delegationYield.limitations.map((limitation) => (
								<Text as="li" role="label" tone="secondary" key={limitation}>
									{limitation}
								</Text>
							))}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</Surface>
	);
}
