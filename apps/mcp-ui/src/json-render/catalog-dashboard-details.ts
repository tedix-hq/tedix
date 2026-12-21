import * as z from "zod";
import {
	alignmentSchema,
	primitiveToneSchema,
	richBadgeVariantSchema,
} from "./catalog-schemas";

export const DataTable = {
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
		data: z.array(z.record(z.string(), z.unknown())).describe("Row data array"),
		pageSize: z.number().nullable().describe("Rows per page"),
		striped: z.boolean().nullable().describe("Striped row styling"),
		compact: z.boolean().nullable().describe("Compact row height"),
	}),
	description:
		"Sortable, paginated data table. Define columns with field mappings and format hints.",
};

export const KeyValuePanel = {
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
};

export const BarList = {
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
};

export const StatusTimeline = {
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
};
