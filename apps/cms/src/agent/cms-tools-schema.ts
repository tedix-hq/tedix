import { CMS_PROXY_BLOCKS_SCHEMAS } from "./cms-proxy-blocks-schemas";
import type { ProxyToolSpec } from "./cms-tool-factories";

export const SCHEMA_TOOL_SPECS: readonly ProxyToolSpec[] = [
	{
		name: "schema_list_collections",
		kind: "proxy",
		title: "List Collections",
		description:
			"List all content collections (content types) with their slug, label, features, and timestamps.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_list_collections.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_list_collections.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "schema_get_collection",
		kind: "proxy",
		title: "Get Collection Schema",
		description:
			"Get detailed collection info including all field definitions, types, and validation rules.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_get_collection.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_get_collection.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "schema_list_block_types",
		kind: "proxy",
		title: "List Block Types",
		description:
			"List database-owned block types with every retained version and fingerprint.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_list_block_types.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_list_block_types.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "schema_get_block_type",
		kind: "proxy",
		title: "Get Block Type",
		description:
			"Get a block type, including its active and retained versions. Read the active fingerprint before updating or activating a version.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_get_block_type.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_get_block_type.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "schema_create_block_type",
		kind: "proxy",
		title: "Create Block Type",
		description:
			"Create a block type with an active version 1. Define its fields before adding the type to a collection's blocks field.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_create_block_type.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_create_block_type.output,
	},
	{
		name: "schema_update_block_type",
		kind: "proxy",
		title: "Update Block Type",
		description:
			"Update metadata or compatible fields using the current active fingerprint. Set breaking=true to retain an incompatible field change as an inactive version.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_update_block_type.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_update_block_type.output,
	},
	{
		name: "schema_activate_block_type_version",
		kind: "proxy",
		title: "Activate Block Type Version",
		description:
			"Make a retained version active using the current active fingerprint as a concurrency check.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_activate_block_type_version.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.schema_activate_block_type_version.output,
	},
	{
		name: "schema_create_collection",
		kind: "proxy",
		title: "Create Collection",
		description:
			"Create a new content collection with its database table and schema.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_create_collection.input,
	},
	{
		name: "schema_update_collection",
		kind: "proxy",
		title: "Update Collection",
		description:
			"Update collection metadata and native Emdash features such as URL patterns, per-entry SEO, comments, and supported workflows.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_update_collection.input,
	},
	{
		name: "schema_delete_collection",
		kind: "proxy",
		title: "Delete Collection",
		description: "Delete a collection and ALL its content. Irreversible.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_delete_collection.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "schema_create_field",
		kind: "proxy",
		title: "Add Field to Collection",
		description:
			"Add a new field (column) to a collection. Use type=blocks with validation.allowedTypes to reference versioned block types.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_create_field.input,
	},
	{
		name: "update_schema_field",
		kind: "proxy",
		title: "Update Collection Field",
		description:
			"Update a field in place. Use schema_get_collection first; type or validation changes may migrate stored values.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.update_schema_field.input,
		upstreamName: "schema_update_field",
	},
	{
		name: "schema_delete_field",
		kind: "proxy",
		title: "Remove Field from Collection",
		description: "Remove a field and delete all its data. Irreversible.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.schema_delete_field.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "list_relations",
		kind: "proxy",
		title: "List Relations",
		description:
			"List Emdash collection relations and their bound fields and link counts.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.list_relations.input,
		annotations: { readOnlyHint: true },
		upstreamName: "relation_list",
	},
	{
		name: "get_relation",
		kind: "proxy",
		title: "Get Relation",
		input: CMS_PROXY_BLOCKS_SCHEMAS.get_relation.input,
		annotations: { readOnlyHint: true },
		upstreamName: "relation_get",
	},
	{
		name: "create_relation",
		kind: "proxy",
		title: "Create Relation",
		description:
			"Define a relation between two collections before binding reference fields.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.create_relation.input,
		upstreamName: "relation_create",
	},
	{
		name: "update_relation",
		kind: "proxy",
		title: "Update Relation",
		input: CMS_PROXY_BLOCKS_SCHEMAS.update_relation.input,
		upstreamName: "relation_update",
	},
	{
		name: "delete_relation",
		kind: "proxy",
		title: "Delete Relation",
		description:
			"Delete a relation and its links and bound reference fields. Irreversible.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.delete_relation.input,
		annotations: { destructiveHint: true },
		upstreamName: "relation_delete",
	},
];
