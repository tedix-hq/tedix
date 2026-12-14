import { CMS_PROXY_TAXONOMY_SCHEMAS } from "./cms-proxy-taxonomy-schemas";
import type { ProxyToolSpec } from "./cms-tool-factories";

export const TAXONOMY_TOOL_SPECS: readonly ProxyToolSpec[] = [
	{
		name: "taxonomy_list",
		kind: "proxy",
		title: "List Taxonomies",
		description: "List taxonomy definitions, optionally in one locale.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_list.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "taxonomy_get",
		kind: "proxy",
		title: "Get Taxonomy Definition",
		description:
			"Get one taxonomy definition. Pass locale when translated definitions share a name.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_get.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "taxonomy_translations",
		kind: "proxy",
		title: "List Taxonomy Translations",
		description:
			"List every locale variant of a taxonomy definition in its translation group.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_translations.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_translations.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "taxonomy_create",
		kind: "proxy",
		title: "Create Taxonomy Definition",
		description:
			"Create a taxonomy definition. Structure applies across locales; translationOf links a new locale variant to an existing definition ID.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_create.input,
	},
	{
		name: "taxonomy_update",
		kind: "proxy",
		title: "Update Taxonomy Definition",
		description:
			"Update translated labels in one locale or shared hierarchy and collection membership across every locale.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_update.input,
	},
	{
		name: "taxonomy_delete",
		kind: "proxy",
		title: "Delete Taxonomy Definition",
		description:
			"Permanently delete the taxonomy in every locale, including all terms and content assignments.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_delete.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "taxonomy_list_terms",
		kind: "proxy",
		title: "List Taxonomy Terms",
		description:
			"List the locale-aware term tree. Use resolveFallback to fill missing translations from the default locale.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_list_terms.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_list_terms.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "taxonomy_term_translations",
		kind: "proxy",
		title: "List Term Translations",
		description:
			"List locale variants of a term. Pass locale when slugs overlap across translation groups.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_term_translations.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_term_translations.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "taxonomy_create_term",
		kind: "proxy",
		title: "Create Taxonomy Term",
		description:
			"Create a new term. For hierarchical taxonomies, specify parentId for nesting.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_create_term.input,
	},
	{
		name: "taxonomy_update_term",
		kind: "proxy",
		title: "Update Taxonomy Term",
		description:
			"Update a term in one locale. Set parentId to null to detach its translation group from a parent.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_update_term.input,
	},
	{
		name: "taxonomy_delete_term",
		kind: "proxy",
		title: "Delete Taxonomy Term",
		description:
			"Permanently delete a term. Delete children first for hierarchical taxonomies.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.taxonomy_delete_term.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "byline_list",
		kind: "proxy",
		title: "List Bylines",
		description:
			"List author bylines with optional search. Use this to find an author ID before assigning or updating a byline.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_list.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.byline_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "byline_get",
		kind: "proxy",
		title: "Get Byline",
		description: "Get a single author byline by ID.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_get.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.byline_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "byline_create",
		kind: "proxy",
		title: "Create Byline",
		description:
			"Create an author byline. Set websiteUrl to the author's profile URL when it should appear in the author bio.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_create.input,
	},
	{
		name: "byline_update",
		kind: "proxy",
		title: "Update Byline",
		description:
			"Partial update of an author byline. Omitted fields are preserved; use websiteUrl for LinkedIn or another trusted author profile.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_update.input,
	},
	{
		name: "byline_delete",
		kind: "proxy",
		title: "Delete Byline",
		description:
			"Delete an author byline. Existing content credits should be inspected before deletion.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_delete.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.byline_delete.output,
		annotations: { destructiveHint: true },
	},
	{
		name: "byline_translations",
		kind: "proxy",
		title: "List Byline Translations",
		description:
			"List all locale variants for one author byline translation group.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_translations.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.byline_translations.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "byline_create_translation",
		kind: "proxy",
		title: "Create Byline Translation",
		description:
			"Create a locale variant for an existing byline. Use this before assigning credits to translated content, because native Emdash hydrates credits strictly per locale.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.byline_create_translation.input,
	},
	{
		name: "list_byline_fields",
		kind: "proxy",
		title: "List Byline Fields",
		description:
			"List native Emdash byline custom-field definitions. Use before setting byline customFields.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.list_byline_fields.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.list_byline_fields.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_byline_field",
		kind: "proxy",
		title: "Get Byline Field",
		description: "Get one native Emdash byline custom-field definition.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.get_byline_field.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.get_byline_field.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "create_byline_field",
		kind: "proxy",
		title: "Create Byline Field",
		description:
			"Create a native Emdash byline custom-field definition. Requires Emdash schema:manage permission.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.create_byline_field.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.create_byline_field.output,
		annotations: { destructiveHint: true },
	},
	{
		name: "update_byline_field",
		kind: "proxy",
		title: "Update Byline Field",
		description:
			"Update a native Emdash byline custom-field definition. Slug and type are immutable upstream.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.update_byline_field.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.update_byline_field.output,
		annotations: { destructiveHint: true },
	},
	{
		name: "delete_byline_field",
		kind: "proxy",
		title: "Delete Byline Field",
		description:
			"Delete a native Emdash byline custom-field definition and its stored values. Check get_byline_field_usage first.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.delete_byline_field.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "get_byline_field_usage",
		kind: "proxy",
		title: "Get Byline Field Usage",
		description:
			"Inspect stored value counts for a native Emdash byline custom field before deleting or changing it.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.get_byline_field_usage.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.get_byline_field_usage.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "reorder_byline_fields",
		kind: "proxy",
		title: "Reorder Byline Fields",
		description:
			"Replace the native Emdash byline custom-field display order with the exact current slug set.",
		input: CMS_PROXY_TAXONOMY_SCHEMAS.reorder_byline_fields.input,
		output: CMS_PROXY_TAXONOMY_SCHEMAS.reorder_byline_fields.output,
		annotations: { destructiveHint: true },
	},
];
