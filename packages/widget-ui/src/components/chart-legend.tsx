"use client";

import type * as React from "react";
import { Legend } from "recharts";
import { cn } from "../lib/utils";
import { useChart } from "./chart-context";
import { getPayloadConfigFromPayload } from "./chart-payload";

export const ChartLegend = Legend;

/**
 * Recharts legend payload item type
 */
export type LegendPayloadItem = {
	dataKey?: string;
	value?: string;
	color?: string;
	type?: string;
	payload?: Record<string, unknown>;
};

export function ChartLegendContent({
	className,
	hideIcon = false,
	payload,
	verticalAlign = "bottom",
	nameKey,
}: React.ComponentProps<"div"> & {
	payload?: LegendPayloadItem[];
	verticalAlign?: "top" | "bottom";
	hideIcon?: boolean;
	nameKey?: string;
}) {
	const { config } = useChart();

	if (!payload?.length) {
		return null;
	}

	return (
		<div
			className={cn(
				"flex items-center justify-center gap-4",
				verticalAlign === "top" ? "pb-3" : "pt-3",
				className,
			)}
		>
			{payload.map((item: LegendPayloadItem, index: number) => {
				const key = `${nameKey || item.dataKey || "value"}`;
				const itemConfig = getPayloadConfigFromPayload(config, item, key);

				return (
					<div
						key={`${item.dataKey}-${item.value}-${index}`}
						className={cn(
							"flex items-center gap-1.5 [&>svg]:h-3 [&>svg]:w-3 [&>svg]:text-muted-foreground",
						)}
					>
						{itemConfig?.icon && !hideIcon ? (
							<itemConfig.icon />
						) : (
							<div
								className="h-2 w-2 shrink-0 rounded-[2px]"
								style={{
									backgroundColor: item.color,
								}}
							/>
						)}
						{itemConfig?.label}
					</div>
				);
			})}
		</div>
	);
}
