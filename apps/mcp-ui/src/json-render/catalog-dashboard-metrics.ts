import * as z from "zod";
import {
	dataChartPropsSchema,
	numberOrStringSchema,
	primitiveToneSchema,
	responsiveColumnsSchema,
	richBadgeVariantSchema,
} from "./catalog-schemas";

export const MetricCard = {
	props: z.object({
		label: z.string().describe("Metric label (e.g., 'Revenue')"),
		value: z.string().describe("Metric value (e.g., '$142,500')"),
		change: z.string().nullable().describe("Change indicator (e.g., '+12%')"),
		changeType: z
			.enum(["positive", "negative", "neutral"])
			.nullable()
			.describe("Change sentiment"),
		icon: z.string().nullable().describe("Optional icon"),
		format: z
			.enum(["number", "currency", "percent"])
			.nullable()
			.describe("Value format hint"),
	}),
	description:
		"Dashboard KPI metric tile. Shows a labeled value with optional change indicator.",
};

export const MetricTrend = {
	props: z.object({
		label: z.string().describe("Metric label"),
		value: numberOrStringSchema.describe("Metric value"),
		unit: z.string().nullable().describe("Unit suffix shown beside the value"),
		trend: z
			.string()
			.nullable()
			.describe("Trend delta text such as '12%' or '$4.2k'"),
		trendLabel: z
			.string()
			.nullable()
			.describe("Context for the trend, such as 'vs last week'"),
		direction: z
			.enum(["up", "down", "flat"])
			.nullable()
			.describe("Trend direction"),
		description: z.string().nullable().describe("Short supporting metric note"),
		badge: z.string().nullable().describe("Optional metric badge"),
		badgeVariant: richBadgeVariantSchema,
		tone: primitiveToneSchema,
		format: z
			.enum(["number", "currency", "percent", "text"])
			.nullable()
			.describe("Value formatter for numeric values"),
		currency: z
			.string()
			.nullable()
			.describe("Currency code for currency formatting"),
		variant: z
			.enum(["card", "plain", "inline"])
			.nullable()
			.describe("Visual container style"),
	}),
	description:
		"Single compact KPI/trend primitive for summaries, headers, and dense dashboards. Use StatGrid for multiple related metrics.",
};

export const DataChart = {
	props: dataChartPropsSchema,
	description:
		"Agent-safe chart primitive for trends, time series, categorical counts, and compact dashboards. Use this instead of raw Recharts or hand-built chart markup.",
};

export const StatGrid = {
	props: z.object({
		title: z.string().nullable().describe("Optional grid heading"),
		description: z.string().nullable().describe("Optional grid description"),
		stats: z
			.array(
				z.object({
					label: z.string().describe("Metric label"),
					value: numberOrStringSchema.describe("Metric value"),
					unit: z
						.string()
						.nullable()
						.describe("Unit suffix shown beside the value"),
					description: z.string().nullable().describe("Short supporting text"),
					change: z
						.string()
						.nullable()
						.describe("Change indicator such as '+12%'"),
					changeType: z
						.enum(["positive", "negative", "neutral"])
						.nullable()
						.describe("Change sentiment"),
					badge: z.string().nullable().describe("Optional small badge text"),
					badgeVariant: richBadgeVariantSchema,
					tone: primitiveToneSchema,
					progress: z
						.number()
						.min(0)
						.max(100)
						.nullable()
						.describe("Optional 0-100 progress bar"),
					format: z
						.enum(["number", "currency", "percent", "text"])
						.nullable()
						.describe("Value formatter for numeric values"),
					currency: z
						.string()
						.nullable()
						.describe("Currency code for currency formatting"),
				}),
			)
			.describe("Stat cards to render"),
		columns: responsiveColumnsSchema.nullable(),
		variant: z
			.enum(["cards", "panel", "minimal"])
			.nullable()
			.describe("Visual container style"),
		density: z
			.enum(["compact", "comfortable"])
			.nullable()
			.describe("Spacing density"),
	}),
	description:
		"Responsive dashboard stat grid with badges, change indicators, semantic tones, and optional progress bars.",
};
