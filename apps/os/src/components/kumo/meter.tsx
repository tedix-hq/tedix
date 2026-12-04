import { Meter as KumoMeter } from "@cloudflare/kumo/components/meter";
import type { ComponentProps } from "react";

import {
	formatPercent,
	osLocale,
	useOsFormattingPreferences,
} from "@/lib/format";
import { cn } from "@/lib/utils";

type MeterProps = ComponentProps<typeof KumoMeter> & {
	/** Keep the accessible caption when adjacent content already labels a dense row. */
	hideLabel?: boolean;
};

function Meter({
	"aria-label": ariaLabel,
	className,
	hideLabel = false,
	indicatorClassName,
	label,
	showValue = !hideLabel,
	value,
	min = 0,
	max = 100,
	customValue,
	...props
}: MeterProps) {
	useOsFormattingPreferences();
	const share = max > min ? (value - min) / (max - min) : 0;
	const valueText = customValue ?? formatPercent(share);
	return (
		<KumoMeter
			value={value}
			min={min}
			max={max}
			locale={osLocale()}
			customValue={showValue ? valueText : undefined}
			getAriaValueText={() => valueText}
			aria-label={ariaLabel ?? label}
			data-slot="meter"
			label={label}
			showValue={showValue}
			className={cn(
				"min-w-0 type-tedix-body",
				hideLabel && "[&>div:first-child]:sr-only",
				className,
			)}
			indicatorClassName={cn(
				"duration-tedix-structural ease-tedix-standard motion-reduce:transition-none",
				indicatorClassName,
			)}
			{...props}
		/>
	);
}

export { Meter };
