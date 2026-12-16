import * as z from "zod";
import {
	alignmentSchema,
	dataChartPropsSchema,
	numberOrStringSchema,
	primitiveToneSchema,
	responsiveColumnsSchema,
	richBadgeVariantSchema,
} from "./catalog-schemas";

export const dashboardComponents = {
	Section: {
		props: z.object({
			title: z.string().nullable().describe("Section heading"),
			description: z.string().nullable().describe("Section description"),
			collapsible: z.boolean().nullable().describe("Allow collapsing"),
		}),
		// `children` is the default slot — json-render 0.20 warns when a spec
		// uses `slots.default`, so only genuinely named regions belong here.
		// `header` and `footer` let a spec put real components (badge rows,
		// action buttons, summaries) around the body instead of being limited
		// to the flat title/description strings above.
		slots: ["header", "footer"],
		description:
			"Content section with optional heading, description, and collapsible behavior. Use the `header` slot for controls or badges beside the heading and the `footer` slot for actions or summaries below the body; plain body content goes in children.",
	},

	Divider: {
		props: z.object({
			label: z.string().nullable().describe("Optional divider label"),
		}),
		description: "Horizontal divider/separator with optional label",
	},

	SectionHeader: {
		props: z.object({
			title: z.string().nullable().describe("Primary section title"),
			description: z
				.string()
				.nullable()
				.describe("Short supporting section copy"),
			eyebrow: z
				.string()
				.nullable()
				.describe("Small uppercase context label above the title"),
			meta: z
				.string()
				.nullable()
				.describe("Small secondary metadata such as date range or scope"),
			badge: z.string().nullable().describe("Optional status/count badge"),
			badgeVariant: richBadgeVariantSchema,
			actionLabel: z
				.string()
				.nullable()
				.describe("Optional compact header action label"),
			align: alignmentSchema,
			density: z
				.enum(["compact", "comfortable"])
				.nullable()
				.describe("Header spacing and type scale"),
			divider: z
				.boolean()
				.nullable()
				.describe("Render a subtle bottom divider"),
		}),
		description:
			"Compact section header with eyebrow, title, description, metadata, badge, and optional action. Use instead of hand-built Heading/Text/Badge stacks.",
	},

	// =====================================================================
	// DATA COMPONENTS (Tedix Custom)
	// =====================================================================

	MetricCard: {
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
	},

	MetricTrend: {
		props: z.object({
			label: z.string().describe("Metric label"),
			value: numberOrStringSchema.describe("Metric value"),
			unit: z
				.string()
				.nullable()
				.describe("Unit suffix shown beside the value"),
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
			description: z
				.string()
				.nullable()
				.describe("Short supporting metric note"),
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
	},

	DataTable: {
		props: z.object({
			columns: z
				.array(
					z.object({
						header: z.string().describe("Column header text"),
						field: z.string().describe("Field path in row data"),
						format: z
							.enum(["text", "number", "currency", "percent", "date", "badge"])
							.nullable()
							.describe("Cell format"),
						align: alignmentSchema,
						sortable: z.boolean().nullable().describe("Allow sorting"),
						width: z
							.string()
							.nullable()
							.describe("Column width (e.g., '200px', '30%')"),
					}),
				)
				.describe("Column definitions"),
			data: z
				.array(z.record(z.string(), z.unknown()))
				.describe("Row data array"),
			pageSize: z.number().nullable().describe("Rows per page"),
			striped: z.boolean().nullable().describe("Striped row styling"),
			compact: z.boolean().nullable().describe("Compact row height"),
		}),
		description:
			"Sortable, paginated data table. Define columns with field mappings and format hints.",
	},

	DataChart: {
		props: dataChartPropsSchema,
		description:
			"Agent-safe chart primitive for trends, time series, categorical counts, and compact dashboards. Use this instead of raw Recharts or hand-built chart markup.",
	},

	StatGrid: {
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
						description: z
							.string()
							.nullable()
							.describe("Short supporting text"),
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
	},

	KeyValuePanel: {
		props: z.object({
			title: z.string().nullable().describe("Optional panel heading"),
			description: z.string().nullable().describe("Optional panel description"),
			items: z
				.array(
					z.object({
						label: z.string().describe("Field label"),
						value: z
							.union([z.string(), z.number(), z.boolean()])
							.nullable()
							.describe("Field value"),
						description: z
							.string()
							.nullable()
							.describe("Optional supporting text"),
						badge: z.string().nullable().describe("Optional badge text"),
						badgeVariant: richBadgeVariantSchema,
						tone: primitiveToneSchema,
						href: z.string().nullable().describe("Optional link for the value"),
					}),
				)
				.describe("Key/value rows"),
			columns: z
				.number()
				.min(1)
				.max(3)
				.nullable()
				.describe("Responsive column count"),
			density: z
				.enum(["compact", "comfortable"])
				.nullable()
				.describe("Spacing density"),
			variant: z
				.enum(["card", "plain"])
				.nullable()
				.describe("Visual container style"),
		}),
		description:
			"Compact facts panel for metadata, account details, object properties, and summaries.",
	},

	BarList: {
		props: z.object({
			title: z.string().nullable().describe("Optional list heading"),
			description: z.string().nullable().describe("Optional list description"),
			items: z
				.array(
					z.object({
						label: z.string().describe("Bar label"),
						value: z.number().describe("Numeric bar value"),
						max: z
							.number()
							.nullable()
							.describe("Optional item-specific max value"),
						valueLabel: z
							.string()
							.nullable()
							.describe("Preformatted value label"),
						description: z
							.string()
							.nullable()
							.describe("Optional supporting text"),
						badge: z.string().nullable().describe("Optional badge text"),
						badgeVariant: richBadgeVariantSchema,
						tone: primitiveToneSchema,
					}),
				)
				.describe("Bars to render"),
			maxValue: z.number().nullable().describe("Shared max value for all bars"),
			format: z
				.enum(["number", "currency", "percent"])
				.nullable()
				.describe("Value formatter"),
			currency: z
				.string()
				.nullable()
				.describe("Currency code for currency formatting"),
			showValues: z.boolean().nullable().describe("Show numeric labels"),
			showPercent: z
				.boolean()
				.nullable()
				.describe("Show normalized percentages instead of raw values"),
			sort: z
				.enum(["asc", "desc", "none"])
				.nullable()
				.describe("Optional value sort order"),
			limit: z.number().nullable().describe("Maximum number of bars to show"),
			variant: z
				.enum(["card", "plain"])
				.nullable()
				.describe("Visual container style"),
		}),
		description:
			"Horizontal bar list for rankings, distributions, progress summaries, and scored outputs.",
	},

	StatusTimeline: {
		props: z.object({
			title: z.string().nullable().describe("Optional timeline heading"),
			description: z
				.string()
				.nullable()
				.describe("Optional timeline description"),
			items: z
				.array(
					z.object({
						title: z.string().describe("Timeline event title"),
						description: z.string().nullable().describe("Event details"),
						timestamp: z
							.string()
							.nullable()
							.describe("Date/time or relative timestamp"),
						status: z
							.enum([
								"completed",
								"current",
								"pending",
								"warning",
								"error",
								"info",
							])
							.nullable()
							.describe("Event status"),
						statusLabel: z.string().nullable().describe("Inline status label"),
						badge: z.string().nullable().describe("Optional badge text"),
						badgeVariant: richBadgeVariantSchema,
						meta: z
							.string()
							.nullable()
							.describe("Secondary timestamp or metadata"),
					}),
				)
				.describe("Timeline events"),
			density: z
				.enum(["compact", "comfortable"])
				.nullable()
				.describe("Spacing density"),
			showConnectors: z
				.boolean()
				.nullable()
				.describe("Show vertical connector lines"),
			variant: z
				.enum(["card", "plain"])
				.nullable()
				.describe("Visual container style"),
		}),
		description:
			"Vertical status timeline for workflows, orders, incidents, audits, and task progress.",
	},
};
