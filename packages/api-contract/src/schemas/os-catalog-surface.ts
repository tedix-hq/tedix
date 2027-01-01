import * as z from "zod";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";

/**
 * Declarative Kumo trust-catalog entry (`tedix:app/catalog`).
 *
 * Inspired by Google A2UI (`a2ui.org`) and Vercel `json-render`: instead of
 * emitting raw imperative DOM/CSS inside an iframe, an agent or blueprint
 * supplies a validated adjacency map of components (`elements`) plus state and
 * optional Workspace Sheet `dataSources`. Tedix OS renders the surface natively
 * with Kumo components, while `SandboxSlot` embeds an isolated sandbox frame
 * only where custom client code is needed.
 */
export const CATALOG_SURFACE_ENTRY = "tedix:app/catalog";

/** Sheet revision IDs by source slot for a saved catalog share. */
export const CatalogSheetSnapshotSchema = z.object({
	sheetRevisions: z.record(z.string(), z.uuid()),
});

const CatalogIdSchema = z
	.string()
	.min(1)
	.max(80)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

export const CatalogStatePathSchema = z
	.string()
	.min(1)
	.max(200)
	.regex(/^\/?[A-Za-z0-9._/-]+$/);

export const CatalogSheetAggregationSchema = z.strictObject({
	$sheet: z.strictObject({
		source: CatalogIdSchema,
		op: z.enum(["rows", "count", "sum", "avg", "latest", "groupBy", "series"]),
		column: z.string().min(1).max(120).optional(),
		groupBy: z.string().min(1).max(120).optional(),
		limit: z.number().int().min(1).max(100).optional(),
		dateFilterPath: CatalogStatePathSchema.optional(),
	}),
});
export type CatalogSheetAggregation = z.infer<
	typeof CatalogSheetAggregationSchema
>;

/**
 * A prop value may be a literal JSON value, a json-render `$state` binding,
 * an A2UI `path` / `@path` / `literalString` binding, or a `$sheet` query.
 */
export const CatalogDynamicValueSchema = z.union([
	z.strictObject({ $state: CatalogStatePathSchema }),
	z.strictObject({ "@path": CatalogStatePathSchema }),
	z.strictObject({
		path: CatalogStatePathSchema.optional(),
		literalString: z.string().max(4_000).optional(),
	}),
	CatalogSheetAggregationSchema,
	JsonValueSchema,
]);
export type CatalogDynamicValue = z.infer<typeof CatalogDynamicValueSchema>;

export const CatalogActionSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("setState"),
		path: CatalogStatePathSchema,
		value: JsonValueSchema,
	}),
	z.strictObject({
		kind: z.literal("openLink"),
		url: z.string().url().max(2_000),
	}),
	z.strictObject({
		kind: z.literal("askAgent"),
		prompt: z.string().trim().min(1).max(2_000),
	}),
	z.strictObject({
		kind: z.literal("refresh"),
	}),
]);
export type CatalogAction = z.infer<typeof CatalogActionSchema>;

const ChildrenIdsSchema = z.array(CatalogIdSchema).max(60);

export const CatalogElementSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("Stack"),
		direction: z.enum(["vertical", "horizontal"]).optional(),
		gap: z.enum(["sm", "md", "lg"]).optional(),
		align: z.enum(["start", "center", "end", "between"]).optional(),
		children: ChildrenIdsSchema,
	}),
	z.strictObject({
		type: z.literal("Grid"),
		columns: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
		children: ChildrenIdsSchema,
	}),
	z.strictObject({
		type: z.literal("Card"),
		title: z.string().max(200).optional(),
		description: z.string().max(500).optional(),
		tone: z.enum(["base", "raised"]).optional(),
		actions: ChildrenIdsSchema.optional(),
		children: ChildrenIdsSchema,
	}),
	z.strictObject({
		type: z.literal("Tabs"),
		label: z.string().min(1).max(120),
		statePath: CatalogStatePathSchema.optional(),
		defaultValue: z.string().max(80).optional(),
		variant: z.enum(["segmented", "underline"]).optional(),
		tabs: z
			.array(
				z.strictObject({
					value: z.string().min(1).max(80),
					label: z.string().min(1).max(120),
					child: CatalogIdSchema,
				}),
			)
			.min(1)
			.max(12),
	}),
	z.strictObject({
		type: z.literal("Separator"),
	}),
	z.strictObject({
		type: z.literal("DateRangeFilter"),
		label: z.string().min(1).max(120),
		statePath: CatalogStatePathSchema,
		allowCustomRange: z.boolean().optional(),
		presets: z
			.array(
				z.strictObject({
					value: z.string().min(1).max(40),
					label: z.string().min(1).max(80),
				}),
			)
			.min(1)
			.max(10)
			.optional(),
	}),
	z.strictObject({
		type: z.literal("SegmentedControl"),
		label: z.string().min(1).max(120),
		statePath: CatalogStatePathSchema,
		options: z
			.array(
				z.strictObject({
					value: z.string().min(1).max(80),
					label: z.string().min(1).max(80),
				}),
			)
			.min(1)
			.max(10),
	}),
	z.strictObject({
		type: z.literal("Select"),
		label: z.string().min(1).max(120),
		statePath: CatalogStatePathSchema,
		options: z
			.array(
				z.strictObject({
					value: z.string().max(120),
					label: z.string().min(1).max(120),
				}),
			)
			.min(1)
			.max(50),
	}),
	z.strictObject({
		type: z.literal("SearchInput"),
		placeholder: z.string().max(120).optional(),
		statePath: CatalogStatePathSchema,
	}),
	z.strictObject({
		type: z.literal("Button"),
		label: z.string().min(1).max(120),
		variant: z.enum(["primary", "secondary", "outline", "ghost"]).optional(),
		action: CatalogActionSchema,
	}),
	z.strictObject({
		type: z.literal("MetricGrid"),
		columns: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
		metrics: z
			.array(
				z.strictObject({
					label: z.string().min(1).max(120),
					value: CatalogDynamicValueSchema,
					description: CatalogDynamicValueSchema.optional(),
					badge: CatalogDynamicValueSchema.optional(),
					badgeVariant: z.enum(["primary", "secondary", "outline"]).optional(),
				}),
			)
			.min(1)
			.max(12),
	}),
	z.strictObject({
		type: z.literal("Chart"),
		label: z.string().min(1).max(160),
		chartType: z.enum(["line", "bar", "area", "combo"]).optional(),
		height: z.number().int().min(140).max(520).optional(),
		categories: CatalogDynamicValueSchema,
		series: z
			.array(
				z.strictObject({
					name: z.string().min(1).max(120),
					type: z.enum(["line", "bar", "area"]).optional(),
					tone: z
						.union([
							z.literal(1),
							z.literal(2),
							z.literal(3),
							z.literal(4),
							z.literal(5),
							z.literal(6),
						])
						.optional(),
					values: CatalogDynamicValueSchema,
				}),
			)
			.min(1)
			.max(8),
	}),
	z.strictObject({
		type: z.literal("HorizontalBars"),
		label: z.string().min(1).max(160),
		items: CatalogDynamicValueSchema,
	}),
	z.strictObject({
		type: z.literal("DataTable"),
		caption: z.string().min(1).max(160),
		data: CatalogDynamicValueSchema,
		searchable: z.boolean().optional(),
		searchPlaceholder: z.string().max(120).optional(),
		pageSize: z.number().int().min(1).max(100).optional(),
		emptyTitle: z.string().max(160).optional(),
		emptyDescription: z.string().max(300).optional(),
		columns: z
			.array(
				z.strictObject({
					key: z.string().min(1).max(120),
					label: z.string().min(1).max(120),
					align: z.enum(["start", "end"]).optional(),
					format: z.enum(["text", "number", "badge", "link"]).optional(),
					sortable: z.boolean().optional(),
				}),
			)
			.min(1)
			.max(20),
	}),
	z.strictObject({
		type: z.literal("Text"),
		text: CatalogDynamicValueSchema,
		variant: z
			.enum(["title", "section", "body", "label", "caption"])
			.optional(),
	}),
	z.strictObject({
		type: z.literal("Badge"),
		text: CatalogDynamicValueSchema,
		variant: z.enum(["primary", "secondary", "outline"]).optional(),
	}),
	z.strictObject({
		type: z.literal("Alert"),
		title: z.string().min(1).max(200),
		description: z.string().max(1_000).optional(),
		variant: z.enum(["info", "warning", "danger"]).optional(),
	}),
	z.strictObject({
		type: z.literal("EmptyState"),
		title: z.string().min(1).max(200),
		description: z.string().max(500).optional(),
	}),
	z.strictObject({
		type: z.literal("SandboxSlot"),
		title: z.string().min(1).max(120),
		height: z.number().int().min(120).max(900).optional(),
		clientCode: z.string().min(1).max(100_000),
	}),
]);
export type CatalogElement = z.infer<typeof CatalogElementSchema>;

export const CatalogSheetSourceSchema = z.strictObject({
	slot: z.string().min(1).max(160),
	sheetTitle: z.string().min(1).max(160).optional(),
	dateColumn: z.string().min(1).max(120).optional(),
});
export type CatalogSheetSource = z.infer<typeof CatalogSheetSourceSchema>;

export const CatalogSurfaceConfigSchema = z
	.strictObject({
		version: z.literal(1),
		title: z.string().max(200).optional(),
		subtitle: z.string().max(500).optional(),
		state: z.record(z.string().max(80), JsonValueSchema).optional(),
		dataSources: z.record(CatalogIdSchema, CatalogSheetSourceSchema).optional(),
		root: CatalogIdSchema,
		elements: z.record(CatalogIdSchema, CatalogElementSchema),
	})
	.superRefine((surface, ctx) => {
		const keys = Object.keys(surface.elements);
		if (keys.length === 0 || keys.length > 200) {
			ctx.addIssue({
				code: "custom",
				path: ["elements"],
				message: "Surface must contain between 1 and 200 elements",
			});
			return;
		}
		if (!Object.hasOwn(surface.elements, surface.root)) {
			ctx.addIssue({
				code: "custom",
				path: ["root"],
				message: `Root element "${surface.root}" does not exist in elements`,
			});
		}
	});
export type CatalogSurfaceConfig = z.infer<typeof CatalogSurfaceConfigSchema>;
