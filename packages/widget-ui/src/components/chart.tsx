"use client";

import { AlertCircle, BarChart3 } from "lucide-react";
import * as React from "react";
import { ResponsiveContainer } from "recharts";

import { cn } from "../lib/utils";
import type { StatefulComponentProps } from "../types/stateful-component-props";
import { Alert, AlertDescription, AlertTitle } from "./alert";
import { Button } from "./button";
import { type ChartConfig, ChartContext } from "./chart-context";
import { renderChartStyle } from "./chart-style";
import { Skeleton } from "./skeleton";

export function ChartContainer({
	id,
	className,
	children,
	config,
	isLoading,
	error,
	isEmpty,
	onRetry,
	emptyMessage = "No chart data available",
	...props
}: React.ComponentProps<"div"> &
	StatefulComponentProps & {
		config: ChartConfig;
		children: React.ComponentProps<typeof ResponsiveContainer>["children"];
		emptyMessage?: string;
	}) {
	const uniqueId = React.useId();
	const chartId = `chart-${id || uniqueId.replace(/:/g, "")}`;

	// Loading state
	if (isLoading) {
		return (
			<div
				data-slot="chart"
				className={cn("flex aspect-video justify-center", className)}
				{...props}
			>
				<Skeleton className="h-full w-full" />
			</div>
		);
	}

	// Error state
	if (error) {
		const errorMessage =
			typeof error === "string"
				? error
				: error instanceof Error
					? error.message
					: "Error loading chart";
		return (
			<div
				data-slot="chart"
				className={cn("flex aspect-video justify-center", className)}
				{...props}
			>
				<Alert color="danger" variant="soft" className="w-full">
					<AlertCircle className="h-4 w-4" />
					<AlertTitle>Failed to load chart</AlertTitle>
					<AlertDescription className="flex items-center justify-between">
						<span>{errorMessage}</span>
						{onRetry && (
							<Button variant="outline" size="sm" onClick={onRetry}>
								Retry
							</Button>
						)}
					</AlertDescription>
				</Alert>
			</div>
		);
	}

	// Empty state
	if (isEmpty) {
		return (
			<div
				data-slot="chart"
				className={cn("flex aspect-video justify-center", className)}
				{...props}
			>
				<div className="flex w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed">
					<BarChart3 className="h-12 w-12 text-muted-foreground" />
					<p className="text-muted-foreground text-sm">{emptyMessage}</p>
				</div>
			</div>
		);
	}

	return (
		<ChartContext.Provider value={{ config }}>
			<div
				data-slot="chart"
				data-chart={chartId}
				className={cn(
					"flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border/50 [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-hidden [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector[stroke='#fff']]:stroke-transparent [&_.recharts-sector]:outline-hidden [&_.recharts-surface]:outline-hidden",
					className,
				)}
				{...props}
			>
				<ChartStyle id={chartId} config={config} />
				<ResponsiveContainer
					width="100%"
					height="100%"
					minWidth={1}
					minHeight={1}
				>
					{children}
				</ResponsiveContainer>
			</div>
		</ChartContext.Provider>
	);
}

const ChartStyle = ({ id, config }: { id: string; config: ChartConfig }) => {
	const css = renderChartStyle(id, config);
	return css ? <style>{css}</style> : null;
};
