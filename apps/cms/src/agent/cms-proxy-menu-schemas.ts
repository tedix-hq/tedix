import * as z from "zod";
import {
	CmsLocaleSchema,
	GetResponseSchema,
	ListResponseSchema,
	TranslationsResponseSchema,
} from "./cms-proxy-shared-schemas";

const MenuItemSchema: z.ZodType = z.lazy(() =>
	z
		.object({
			id: z.string(),
			label: z.string().optional(),
			type: z.string().optional(),
			customUrl: z.string().nullable().optional(),
			referenceCollection: z.string().nullable().optional(),
			referenceId: z.string().nullable().optional(),
			titleAttr: z.string().nullable().optional(),
			target: z.string().nullable().optional(),
			cssClasses: z.string().nullable().optional(),
			parentId: z.string().nullable().optional(),
			sortOrder: z.number().int().optional(),
			children: z.array(MenuItemSchema).optional(),
		})
		.catchall(z.unknown()),
);

export const MenuSchema = z
	.object({
		id: z.string().optional(),
		name: z.string(),
		label: z.string().optional(),
		locale: z.string().nullable().optional(),
		translationGroup: z.string().nullable().optional(),
		items: z.array(MenuItemSchema).optional(),
	})
	.catchall(z.unknown());

export const CMS_PROXY_MENU_SCHEMAS = {
	menu_list: {
		input: z.object({
			locale: z
				.string()
				.optional()
				.describe("Locale filter, e.g. 'en' or 'de'"),
		}),
		output: ListResponseSchema(MenuSchema),
	},
	menu_get: {
		input: z.object({
			name: z.string().describe("Menu name"),
			locale: z
				.string()
				.optional()
				.describe("Locale to resolve when the menu exists in multiple locales"),
		}),
		output: GetResponseSchema(MenuSchema, false),
	},
	menu_translations: {
		input: z.object({ name: z.string(), locale: CmsLocaleSchema.optional() }),
		output: TranslationsResponseSchema(MenuSchema),
	},
	menu_create: {
		input: z.object({
			name: z.string().describe("Stable identifier (lowercase, underscores)"),
			label: z.string().describe("Display name"),
			locale: z
				.string()
				.optional()
				.describe("Locale for this menu, e.g. 'en' or 'de'"),
			translationOf: z
				.string()
				.optional()
				.describe(
					"Existing menu ID to create this locale variant from; requires locale",
				),
		}),
	},
	menu_update: {
		input: z.object({
			name: z.string().describe("Menu name"),
			label: z.string().describe("New display label"),
			locale: z.string().optional().describe("Locale of the menu to update"),
		}),
	},
	menu_delete: {
		input: z.object({
			name: z.string().describe("Menu name"),
			locale: z.string().optional().describe("Locale of the menu to delete"),
		}),
	},
	menu_set_items: {
		input: z.object({
			name: z.string().describe("Menu name"),
			locale: z.string().optional().describe("Locale of the menu to rewrite"),
			items: z.array(
				z.object({
					label: z.string().describe("Item display text"),
					type: z
						.enum(["custom", "page", "post", "taxonomy", "collection"])
						.describe("Item kind"),
					customUrl: z.string().optional().describe("URL for type='custom'"),
					referenceCollection: z.string().optional(),
					referenceId: z.string().optional(),
					titleAttr: z.string().optional(),
					target: z.string().optional(),
					cssClasses: z.string().optional(),
					parentIndex: z
						.number()
						.int()
						.nonnegative()
						.optional()
						.describe("Array index of parent item for nesting"),
				}),
			),
		}),
	},
} as const;
