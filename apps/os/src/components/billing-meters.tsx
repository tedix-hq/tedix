import type { BillingMeter } from "@tedix/api-contract/schemas/billing";
import { STORAGE_GB_BYTES } from "@tedix/api-contract/utils/billing-meters";
import { BillingCard } from "@/components/billing-card";
import { Meter } from "@/components/kumo/meter";
import { Text } from "@/components/kumo/text";
import { formatCredits, usagePercent } from "@/lib/billing-credits";
import { formatCount } from "@/lib/format";

/** "12.3 GB" for storage meters; counts stay in their own units. */
function formatMeterUnits(meter: BillingMeter, units: number): string {
	if (meter.unit === "bytes") {
		return `${new Intl.NumberFormat(undefined, {
			maximumFractionDigits: 1,
		}).format(units / STORAGE_GB_BYTES)} GB`;
	}
	return formatCount(units);
}

/**
 * The plan's usage meters — tool runs, background work and storage — with
 * each meter's included amount, used amount and credits charged.
 */
export function BillingMetersCard({ meters }: { meters: BillingMeter[] }) {
	return (
		<BillingCard title="Included allowances" bodyClassName="grid gap-4">
			{meters.map((meter) => {
				const percent = usagePercent(meter.used, meter.included);
				const usedLabel = formatMeterUnits(meter, meter.used);
				const includedLabel = formatMeterUnits(meter, meter.included);
				const label = `${usedLabel} of ${includedLabel}`;
				return (
					<div key={meter.id} className="grid gap-1.5">
						<div className="flex items-baseline justify-between gap-3">
							<Text weight="medium">{meter.name}</Text>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="tabular-nums"
							>
								{meter.chargedCredits > 0
									? `${formatCredits(meter.chargedCredits)} charged`
									: "No charges"}
							</Text>
						</div>
						<Meter
							label={`${meter.name}: ${label} used`}
							hideLabel
							value={percent}
							getAriaValueText={() => `${label} used`}
						/>
						<Text role="label" tone="secondary" className="tabular-nums">
							{label} used
						</Text>
					</div>
				);
			})}
		</BillingCard>
	);
}
