import * as z from "zod";
import {
	comparisonFilterStateSchema,
	comparisonLayoutItemSchema,
	comparisonWidgetStateSchema,
	listingGroupSchema,
} from "./catalog-schemas";

export const searchComponents = {
	EmptyState: {
		props: z.object({
			title: z.string().describe("Empty state heading"),
			description: z.string().nullable().describe("Helpful description"),
			icon: z.string().nullable().describe("Icon name"),
			actionLabel: z.string().nullable().describe("CTA button label"),
			action: z.string().nullable().describe("CTA action name"),
		}),
		description: "Placeholder for empty/no-data states with optional CTA",
	},

	AnswerBlock: {
		props: z.object({
			answer: z
				.string()
				.describe("AI-generated answer text (supports markdown)"),
			query: z.string().nullable().describe("Original query for context"),
			sources: z
				.array(
					z.object({
						title: z.string(),
						url: z.string(),
						snippet: z.string().nullable(),
					}),
				)
				.nullable()
				.describe("Source citations"),
		}),
		description:
			"AI answer block with markdown rendering and source citations. For content/knowledge search results.",
	},

	ComparisonLayout: {
		props: z.object({
			results: z
				.array(comparisonLayoutItemSchema)
				.nullable()
				.describe("Comparison results array"),
			items: z
				.array(comparisonLayoutItemSchema)
				.nullable()
				.describe("Alias for results; useful when tool output uses /items"),
			query: z.string().nullable().describe("Search query shown in the header"),
			batchMode: z
				.boolean()
				.nullable()
				.describe("Enable grouped multi-product comparison mode"),
			listingGroups: z
				.array(listingGroupSchema)
				.nullable()
				.describe("Grouped results for batch mode"),
			batchContext: z
				.string()
				.nullable()
				.describe("Subtitle/context for batch searches"),
			currency: z.string().nullable().describe("Currency code"),
			vertical: z
				.enum([
					"ecommerce",
					"real_estate",
					"automotive",
					"jobs",
					"travel",
					"crypto",
					"services",
					"marketplace",
				])
				.nullable()
				.describe("Vertical-specific comparison styling"),
			hideFilters: z.boolean().nullable().describe("Hide the filter bar"),
			strings: z
				.record(z.string(), z.unknown())
				.nullable()
				.describe("Localized UI strings override map"),
			sortBy: z
				.enum(["relevance", "price", "rating", "delivery"])
				.nullable()
				.describe("Initial sort option"),
			filters: comparisonFilterStateSchema
				.nullable()
				.describe("Initial filter state"),
			selectedIds: z
				.array(z.string())
				.nullable()
				.describe("Initially selected comparison item IDs"),
			allowFullscreen: z
				.boolean()
				.nullable()
				.describe("Allow fullscreen toggle"),
			className: z
				.string()
				.nullable()
				.describe("Optional extra container classes"),
			metadata: z
				.record(z.string(), z.unknown())
				.nullable()
				.describe("Extra metadata forwarded to the layout"),
			isLoading: z.boolean().nullable().describe("Render loading state"),
			error: z.string().nullable().describe("Optional inline error content"),
			errorTitle: z.string().nullable().describe("Custom error title"),
			errorMessage: z.string().nullable().describe("Custom error message"),
			emptyTitle: z.string().nullable().describe("Custom empty state title"),
			emptyMessage: z
				.string()
				.nullable()
				.describe("Custom empty state message"),
			comparePrompt: z
				.string()
				.nullable()
				.describe(
					"Optional follow-up prompt template with {query}, {count}, and {items} placeholders",
				),
			widgetState: comparisonWidgetStateSchema
				.nullable()
				.describe(
					"Persisted layout state; bind this with $bindState for host persistence",
				),
		}),
		description:
			"Full-featured price comparison experience with carousel, filters, compare tray, fullscreen mode, and product detail dialog. Best for Find/search results.",
	},

	ItemDetailDialog: {
		props: z.object({
			item: z
				.record(z.string(), z.unknown())
				.nullable()
				.describe(
					"The selected item object to display in the dialog. Bind to $state: '/selectedItem'.",
				),
		}),
		slots: [],
		description:
			"Modal dialog showing full details of a selected product/item. Wire on.close to clear the selectedItem state.",
	},
};
