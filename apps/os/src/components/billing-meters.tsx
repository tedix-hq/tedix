import type { BillingMeter } from "@tedix/api-contract/schemas/billing-credits";
import { BillingCard } from "@/components/billing-card";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { Text } from "@/components/kumo/text";
import { Meter } from "@/components/kumo/meter";
import { usagePercent } from "@/lib/billing-credits";
import { formatBillingStorage, formatCount, formatCredits } from "@/lib/format";

/** "12.3 GB" for storage meters; counts stay in their own units. */
function formatMeterUnits(meter: BillingMeter, units: number): string {
	if (meter.unit === "bytes") {
		return formatBillingStorage(units);
	}
	return formatCount(units);
}

type Row = BillingMeter & Record<string, unknown>;

const COLUMNS: TableColumn<Row>[] = [
	{ header: "Allowance", accessor: "name", cellClassName: "font-medium" },
	{
		header: "Used",
		accessor: (meter) => {
			const label = `${formatMeterUnits(meter, meter.used)} of ${formatMeterUnits(meter, meter.included)}`;
			return (
				<div className="grid min-w-24 gap-1 max-sm:whitespace-normal">
					<span>{label}</span>
					<Meter
						label={`${meter.name}: ${label} used`}
						hideLabel
						value={usagePercent(meter.used, meter.included)}
						getAriaValueText={() => `${label} used`}
					/>
				</div>
			);
		},
	},
	{
		header: "Charged",
		accessor: (meter) =>
			meter.chargedCredits > 0
				? formatCredits(meter.chargedCredits)
				: "No charges",
		align: "right",
		headerClassName: "whitespace-nowrap",
	},
];

/**
 * The plan's usage meters — tool runs, background work and storage — with
 * each meter's included amount, used amount and credits charged.
 */
export function BillingMetersCard({ meters }: { meters: BillingMeter[] }) {
	return (
		<BillingCard title="Included allowances">
			<Text tone="secondary">
				Included tool runs use no credits, even when your credit balance is
				zero. A credit reset does not reset your monthly tool-run count or renew
				the tool-run allowance.
			</Text>
			<DataTable
				data={meters as Row[]}
				columns={COLUMNS}
				rowKey={(meter) => meter.id}
				scrollLabel="Included allowances"
				tableClassName="tabular-nums"
				emptyTitle="No allowances on this plan"
			/>
		</BillingCard>
	);
}
