import type { Components } from "@json-render/react";
import {
	GeneratedChart,
	type GeneratedChartProps,
} from "@tedix/widget-ui/generated-chart";
import { Separator } from "@tedix/widget-ui/separator";
import type { tedixCatalog } from "./catalog";
import { BarListComponent, type BarListItem } from "./components/BarList";
import { DataTableComponent } from "./components/DataTable";
import {
	KeyValuePanelComponent,
	type KeyValueItem,
} from "./components/KeyValuePanel";
import { MetricCardComponent } from "./components/MetricCard";
import { MetricTrendComponent } from "./components/MetricTrend";
import { SectionHeaderComponent } from "./components/SectionHeader";
import { StatGridComponent, type StatGridItem } from "./components/StatGrid";
import {
	StatusTimelineComponent,
	type StatusTimelineItem,
} from "./components/StatusTimeline";
import type { DataTableColumn } from "./components/data-table-columns";
import { emitWidgetEvent } from "./emit-widget-event";

export const dashboardRenderers = {
	Section: ({ props, children, slots }) => (
		<section className="space-y-4">
			{(props.title || props.description || slots?.header) && (
				<div className="flex items-start justify-between gap-4">
					{(props.title || props.description) && (
						<div className="space-y-1">
							{props.title && (
								<h2 className="font-semibold text-foreground text-xl">
									{props.title}
								</h2>
							)}
							{props.description && (
								<p className="text-muted-foreground text-sm">
									{props.description}
								</p>
							)}
						</div>
					)}
					{slots?.header && (
						<div className="flex shrink-0 items-center gap-2">
							{slots.header}
						</div>
					)}
				</div>
			)}
			{children}
			{slots?.footer && <div className="pt-2">{slots.footer}</div>}
		</section>
	),
	Divider: ({ props }) => {
		if (props.label) {
			return (
				<div className="relative my-4">
					<Separator />
					<span className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-background px-2 text-muted-foreground text-xs">
						{props.label}
					</span>
				</div>
			);
		}
		return <Separator className="my-4" />;
	},
	SectionHeader: ({ props, on }) => {
		const press = on("press");
		return (
			<SectionHeaderComponent
				title={props.title as string | null | undefined}
				description={props.description as string | null | undefined}
				eyebrow={props.eyebrow as string | null | undefined}
				meta={props.meta as string | null | undefined}
				badge={props.badge as string | null | undefined}
				badgeVariant={props.badgeVariant}
				actionLabel={props.actionLabel as string | null | undefined}
				align={props.align as "left" | "center" | "right" | null | undefined}
				density={props.density as "compact" | "comfortable" | null | undefined}
				divider={props.divider as boolean | null | undefined}
				onAction={() => emitWidgetEvent(press.emit)}
			/>
		);
	},
	MetricCard: ({ props }) => (
		<MetricCardComponent
			label={props.label}
			value={props.value}
			change={props.change}
			changeType={props.changeType}
			icon={props.icon}
			format={props.format}
		/>
	),
	MetricTrend: ({ props }) => (
		<MetricTrendComponent
			label={props.label as string}
			value={props.value as number | string}
			unit={props.unit as string | null | undefined}
			trend={props.trend as string | null | undefined}
			trendLabel={props.trendLabel as string | null | undefined}
			direction={props.direction as "up" | "down" | "flat" | null | undefined}
			description={props.description as string | null | undefined}
			badge={props.badge as string | null | undefined}
			badgeVariant={props.badgeVariant}
			tone={
				props.tone as
					| "default"
					| "success"
					| "warning"
					| "danger"
					| "info"
					| null
					| undefined
			}
			format={
				props.format as
					| "number"
					| "currency"
					| "percent"
					| "text"
					| null
					| undefined
			}
			currency={props.currency as string | null | undefined}
			variant={props.variant as "card" | "plain" | "inline" | null | undefined}
		/>
	),
	DataTable: ({ props }) => (
		<DataTableComponent
			columns={props.columns as DataTableColumn[]}
			data={props.data as Record<string, unknown>[]}
			pageSize={props.pageSize as number | null | undefined}
			striped={props.striped as boolean | null | undefined}
			compact={props.compact as boolean | null | undefined}
		/>
	),
	DataChart: ({ props }) => (
		<GeneratedChart {...(props as GeneratedChartProps)} />
	),
	StatGrid: ({ props }) => (
		<StatGridComponent
			title={props.title as string | null | undefined}
			description={props.description as string | null | undefined}
			stats={props.stats as StatGridItem[]}
			columns={
				props.columns as
					| {
							mobile: number;
							tablet?: number | null;
							desktop?: number | null;
					  }
					| null
					| undefined
			}
			variant={
				props.variant as "cards" | "panel" | "minimal" | null | undefined
			}
			density={props.density as "compact" | "comfortable" | null | undefined}
		/>
	),
	KeyValuePanel: ({ props }) => (
		<KeyValuePanelComponent
			title={props.title as string | null | undefined}
			description={props.description as string | null | undefined}
			items={props.items as KeyValueItem[]}
			columns={props.columns as 1 | 2 | 3 | null | undefined}
			density={props.density as "compact" | "comfortable" | null | undefined}
			variant={props.variant as "card" | "plain" | null | undefined}
		/>
	),
	BarList: ({ props }) => (
		<BarListComponent
			title={props.title as string | null | undefined}
			description={props.description as string | null | undefined}
			items={props.items as BarListItem[]}
			maxValue={props.maxValue as number | null | undefined}
			format={
				props.format as "number" | "currency" | "percent" | null | undefined
			}
			currency={props.currency as string | null | undefined}
			showValues={props.showValues as boolean | null | undefined}
			showPercent={props.showPercent as boolean | null | undefined}
			sort={props.sort as "asc" | "desc" | "none" | null | undefined}
			limit={props.limit as number | null | undefined}
			variant={props.variant as "card" | "plain" | null | undefined}
		/>
	),
	StatusTimeline: ({ props }) => (
		<StatusTimelineComponent
			title={props.title as string | null | undefined}
			description={props.description as string | null | undefined}
			items={props.items as StatusTimelineItem[]}
			density={props.density as "compact" | "comfortable" | null | undefined}
			showConnectors={props.showConnectors as boolean | null | undefined}
			variant={props.variant as "card" | "plain" | null | undefined}
		/>
	),
} satisfies Partial<Components<typeof tedixCatalog>>;
