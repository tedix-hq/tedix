import * as z from "zod";

// Reusable prop schemas shared by the Tedix catalog components.

export const alignmentSchema = z
	.enum(["left", "center", "right"])
	.nullable()
	.describe("Content alignment");

export const badgeVariantSchema = z
	.enum([
		"default",
		"secondary",
		"destructive",
		"success",
		"warning",
		"outline",
	])
	.nullable()
	.describe("Badge variant");

export const richBadgeVariantSchema = z
	.enum([
		"default",
		"soft",
		"secondary",
		"destructive",
		"outline",
		"ghost",
		"link",
		"success",
		"warning",
		"info",
		"discovery",
		"caution",
		"rating",
		"price",
		"overlay",
		"overlay-light",
	])
	.nullable()
	.describe("Extended badge variant");

export const primitiveToneSchema = z
	.enum(["default", "success", "warning", "danger", "info"])
	.nullable()
	.describe("Semantic color tone");

export const numberOrStringSchema = z
	.union([z.number(), z.string()])
	.describe("Numeric or formatted text value");

export const responsiveColumnsSchema = z
	.object({
		mobile: z.number().min(1).max(4).describe("Columns on mobile"),
		tablet: z.number().min(1).max(6).nullable().describe("Columns on tablet"),
		desktop: z.number().min(1).max(8).nullable().describe("Columns on desktop"),
	})
	.describe("Responsive column configuration");

export const comparisonLayoutItemSchema = z.object({
	id: z.string().describe("Stable item ID"),
	title: z.string().describe("Primary result title"),
	subtitle: z.string().optional(),
	description: z.string().optional(),
	image: z.string().optional(),
	images: z.array(z.string()).optional(),
	price: z
		.object({
			amount: z.number(),
			currency: z.string(),
			original: z.number().optional(),
			formatted: z.string().optional(),
		})
		.optional(),
	rating: z
		.object({
			value: z.number(),
			count: z.number().optional(),
			max: z.number().optional(),
		})
		.optional(),
	badge: z
		.object({
			text: z.string(),
			variant: badgeVariantSchema.unwrap(),
		})
		.optional(),
	url: z.string().optional(),
	offerCount: z.number().optional(),
	offers: z
		.array(
			z.object({
				merchantId: z.string().optional(),
				merchantName: z.string(),
				merchantLogo: z.string().optional(),
				price: z.number(),
				currency: z.string(),
				url: z.string().optional(),
				shippingCost: z.number().optional(),
				deliveryDays: z.number().optional(),
				stockStatus: z.string().optional(),
				verified: z.boolean().optional(),
				paymentMethods: z.array(z.string()).optional(),
			}),
		)
		.optional(),
	seller: z
		.object({
			id: z.string().optional(),
			name: z.string(),
			avatar: z.string().optional(),
			verified: z.boolean().optional(),
			rating: z.number().optional(),
		})
		.optional(),
	location: z
		.object({
			lat: z.number().optional(),
			lng: z.number().optional(),
			address: z.string().optional(),
			city: z.string().optional(),
			country: z.string().optional(),
		})
		.optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
});

export const comparisonFilterStateSchema = z.object({
	freeShipping: z.boolean().optional(),
	inStock: z.boolean().optional(),
	topRated: z.boolean().optional(),
});

export const comparisonWidgetStateSchema = z.object({
	selectedIds: z.array(z.string()).optional(),
	sortBy: z.enum(["relevance", "price", "rating", "delivery"]).optional(),
	filters: comparisonFilterStateSchema.optional(),
	view: z.enum(["results", "compare", "alert"]).optional(),
});

export const listingGroupSchema = z.object({
	query: z.string().describe("Product query for this result group"),
	items: z
		.array(comparisonLayoutItemSchema)
		.describe("Results for this product query"),
	totalResults: z.number().describe("Total results found for this group"),
	error: z.string().optional().describe("Optional group-level error message"),
});

export const chartDatumSchema = z.record(
	z.string(),
	z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

export const chartSeriesSchema = z.object({
	key: z.string().describe("Numeric field in each data row"),
	label: z.string().nullable().describe("Human label for this series"),
	color: z
		.enum(["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6"])
		.nullable()
		.describe("Internal palette token. Do not use arbitrary CSS colors."),
	stack: z
		.string()
		.nullable()
		.describe("Optional stack group for stacked area/bar charts"),
});

export const dataChartPropsSchema = z.object({
	title: z.string().nullable().describe("Optional chart title"),
	description: z.string().nullable().describe("Optional chart description"),
	data: z.array(chartDatumSchema).describe("Chart data rows"),
	variant: z
		.enum(["line", "area", "bar", "donut"])
		.nullable()
		.describe("Chart visualization type"),
	xKey: z
		.string()
		.nullable()
		.describe("Field for x-axis labels on line/area/bar charts"),
	yKeys: z
		.array(z.string())
		.nullable()
		.describe("Numeric fields to plot when series is not provided"),
	series: z
		.array(chartSeriesSchema)
		.nullable()
		.describe("Explicit series definitions for line/area/bar charts"),
	nameKey: z.string().nullable().describe("Label field for donut slices"),
	valueKey: z
		.string()
		.nullable()
		.describe("Numeric value field for donut slices"),
	height: z
		.number()
		.min(140)
		.max(520)
		.nullable()
		.describe("Chart height in pixels"),
	showLegend: z.boolean().nullable().describe("Show chart legend"),
	showTooltip: z.boolean().nullable().describe("Show chart tooltip"),
	stacked: z.boolean().nullable().describe("Stack series where supported"),
});
