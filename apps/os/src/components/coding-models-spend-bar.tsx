import { Meter } from "@/components/kumo/meter";
import { formatUsd } from "@/lib/format";

export function SpendBar({
	costUsd,
	limitUsd,
}: {
	costUsd: number;
	limitUsd: number;
}) {
	return (
		<Meter
			className="w-full max-w-72"
			label={`${formatUsd(costUsd)} of ${formatUsd(limitUsd)} this month`}
			value={Math.min(costUsd, limitUsd)}
			max={limitUsd}
			indicatorClassName={costUsd >= limitUsd ? "bg-kumo-danger" : undefined}
		/>
	);
}
