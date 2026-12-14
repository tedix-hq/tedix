import {
	blockFieldDefinitionSchema as NativeBlockFieldSchema,
	blockTypeSchema as NativeBlockTypeSchema,
	createCollectionBody,
	updateCollectionBody,
	createFieldBody,
	updateFieldBody,
	createSectionBody,
	updateSectionBody,
	sectionsListQuery,
	sectionSchema,
	sectionListResponseSchema,
} from "emdash/api/schemas";
import * as z from "zod";
import {
	ListResponseSchema,
	GetResponseSchema,
	blockSlug,
} from "./cms-proxy-shared-schemas";

const FieldDefSchema = z
	.object({
		slug: z.string(),
		label: z.string().optional(),
		type: z.string(),
		required: z.boolean().optional(),
		unique: z.boolean().optional(),
		defaultValue: z.unknown().optional(),
		validation: z.record(z.string(), z.unknown()).optional(),
		widget: z.string().nullable().optional(),
		options: z.record(z.string(), z.unknown()).optional(),
		sortOrder: z.number().int().optional(),
		searchable: z.boolean().optional(),
		translatable: z.boolean().optional(),
	})
	.catchall(z.unknown());

export const CollectionSchema = z
	.object({
		slug: z.string(),
		label: z.string().optional(),
		labelSingular: z.string().nullable().optional(),
		description: z.string().nullable().optional(),
		icon: z.string().nullable().optional(),
		supports: z.array(z.string()).optional(),
		urlPattern: z.string().nullable().optional(),
		hasSeo: z.boolean().optional(),
		fields: z.array(FieldDefSchema).optional(),
		createdAt: z.string().optional(),
		updatedAt: z.string().optional(),
	})
	.catchall(z.unknown());

// Native JSON Schema is the boundary between independently resolved Zod versions.
const BlockFieldSchema = z.fromJSONSchema(
	NativeBlockFieldSchema.toJSONSchema(),
);

const BlockTypeSchema = z.fromJSONSchema(NativeBlockTypeSchema.toJSONSchema());

const relationLabelsSchema = z.object({
	parentLabel: z.string().min(1).max(200).optional(),
	parentLabelSingular: z.string().min(1).max(200).nullable().optional(),
	childLabel: z.string().min(1).max(200).optional(),
	childLabelSingular: z.string().min(1).max(200).nullable().optional(),
	maxChildrenPerParent: z.number().int().positive().nullable().optional(),
	maxParentsPerChild: z.number().int().positive().nullable().optional(),
});

export const CMS_PROXY_BLOCKS_SCHEMAS = {
	list_sections: {
		input: z.fromJSONSchema(sectionsListQuery.toJSONSchema()),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(sectionListResponseSchema.toJSONSchema()),
		}),
	},
	get_section: {
		input: z.object({ slug: z.string().min(1) }),
		output: GetResponseSchema(
			z.fromJSONSchema(sectionSchema.toJSONSchema()),
			false,
		),
	},
	create_section: {
		input: z.fromJSONSchema(createSectionBody.toJSONSchema()),
		output: GetResponseSchema(
			z.fromJSONSchema(sectionSchema.toJSONSchema()),
			false,
		),
	},
	update_section: {
		input: z.object({
			slug: z.string().min(1).describe("Current section slug"),
			changes: z.fromJSONSchema(updateSectionBody.toJSONSchema()),
		}),
		output: GetResponseSchema(
			z.fromJSONSchema(sectionSchema.toJSONSchema()),
			false,
		),
	},
	delete_section: {
		input: z.object({ slug: z.string().min(1) }),
	},
	set_content_blocks: {
		input: z.object({
			collection: blockSlug,
			id: z.string().min(1),
			field: blockSlug.describe("Native blocks field slug"),
			_rev: z
				.string()
				.min(1)
				.describe("Revision token returned by content_get"),
			blocks: z
				.array(
					z
						.object({
							_type: blockSlug,
							_version: z.number().int().positive(),
							_key: z.string().min(1).optional(),
						})
						.catchall(z.unknown()),
				)
				.max(1000),
		}),
	},
	schema_list_collections: {
		input: z.object({}),
		output: ListResponseSchema(CollectionSchema),
	},
	schema_get_collection: {
		input: z.object({
			slug: z.string().describe("Collection slug"),
		}),
		output: GetResponseSchema(CollectionSchema),
	},
	schema_list_block_types: {
		input: z.object({}),
		output: ListResponseSchema(BlockTypeSchema),
	},
	schema_get_block_type: {
		input: z.object({ slug: blockSlug }),
		output: GetResponseSchema(BlockTypeSchema),
	},
	schema_create_block_type: {
		input: z
			.object({
				slug: blockSlug,
				label: z.string().min(1).max(200),
				description: z.string().optional(),
				icon: z.string().optional(),
				category: z.string().optional(),
				fields: z.array(BlockFieldSchema),
			})
			.strict(),
		output: GetResponseSchema(BlockTypeSchema),
	},
	schema_update_block_type: {
		input: z
			.object({
				slug: blockSlug,
				expectedFingerprint: z.string().min(1),
				label: z.string().min(1).max(200).optional(),
				description: z.string().nullish(),
				icon: z.string().nullish(),
				category: z.string().nullish(),
				fields: z.array(BlockFieldSchema).optional(),
				breaking: z.boolean().optional(),
			})
			.strict(),
		output: GetResponseSchema(BlockTypeSchema),
	},
	schema_activate_block_type_version: {
		input: z
			.object({
				slug: blockSlug,
				version: z.number().int().positive(),
				expectedFingerprint: z.string().min(1),
			})
			.strict(),
		output: GetResponseSchema(BlockTypeSchema),
	},
	schema_create_collection: {
		input: z.fromJSONSchema(
			createCollectionBody.omit({ source: true }).toJSONSchema(),
		),
	},
	schema_update_collection: {
		input: z.fromJSONSchema(
			updateCollectionBody
				.extend({ slug: createCollectionBody.shape.slug })
				.toJSONSchema(),
		),
	},
	schema_delete_collection: {
		input: z.object({
			slug: z.string().describe("Collection slug to delete"),
			force: z
				.boolean()
				.optional()
				.describe("Force deletion even if collection has content"),
		}),
	},
	schema_create_field: {
		input: z.fromJSONSchema(
			createFieldBody
				.extend({
					collection: blockSlug,
					allowedTypes: z
						.array(z.string())
						.optional()
						.describe(
							"Image/file MIME allowlist; merged into validation.allowedMimeTypes",
						),
				})
				.toJSONSchema(),
		),
	},
	update_schema_field: {
		input: z.fromJSONSchema(
			updateFieldBody
				.extend({
					collection: blockSlug,
					fieldSlug: blockSlug,
				})
				.toJSONSchema(),
		),
	},
	schema_delete_field: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			fieldSlug: z.string().describe("Field slug to remove"),
		}),
	},
	list_relations: {
		input: z.object({ collection: blockSlug.optional() }),
	},
	get_relation: {
		input: z.object({ id: z.string().min(1) }),
	},
	create_relation: {
		input: relationLabelsSchema.extend({
			slug: blockSlug,
			parentCollection: blockSlug,
			childCollection: blockSlug,
			parentLabel: z.string().min(1).max(200),
			childLabel: z.string().min(1).max(200),
		}),
	},
	update_relation: {
		input: relationLabelsSchema
			.extend({ id: z.string().min(1) })
			.refine(
				(value) =>
					Object.entries(value).some(
						([key, field]) => key !== "id" && field !== undefined,
					),
				{ message: "At least one relation field is required" },
			),
	},
	delete_relation: {
		input: z.object({ id: z.string().min(1) }),
	},
} as const;
