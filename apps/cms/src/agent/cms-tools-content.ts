import { callCmsRest } from "./cms-proxy-rest";
import { CMS_PROXY_BLOCKS_SCHEMAS } from "./cms-proxy-blocks-schemas";
import { CMS_PROXY_CONTENT_SCHEMAS } from "./cms-proxy-content-schemas";
import { CMS_PROXY_SITE_SCHEMAS } from "./cms-proxy-site-schemas";
import type { ProxyToolSpec } from "./cms-tool-factories";

export const CONTENT_TOOL_SPECS: readonly ProxyToolSpec[] = [
	{
		name: "content_list",
		kind: "proxy",
		title: "List Content",
		description:
			"List content items in a collection with native Emdash search, filtering, and pagination.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_list.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "list_content_authors",
		kind: "proxy",
		title: "List Content Authors",
		description:
			"List distinct authors and byline credits for a collection's live content. Use filterableByAuthorId rows with content_list authorId filtering; use byline-only rows with list_content_byline_entries.",
		input: CMS_PROXY_CONTENT_SCHEMAS.list_content_authors.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.list_content_authors.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "list_content_byline_entries",
		kind: "proxy",
		title: "List Content Byline Entries",
		description:
			"List content credited to one or more Emdash byline IDs using native byline filtering and cursor pagination. Translated row IDs resolve to their translation groups.",
		input: CMS_PROXY_CONTENT_SCHEMAS.list_content_byline_entries.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.list_content_byline_entries.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "list_calendar_entries",
		kind: "proxy",
		title: "List Publishing Calendar Entries",
		description:
			"Read published and scheduled entries across visible collections using the native calendar. Requires content:read_drafts. From is inclusive, to is exclusive; maximum range 62 days. Follow nextCursor for more entries.",
		input: CMS_PROXY_CONTENT_SCHEMAS.list_calendar_entries.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.list_calendar_entries.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "content_get",
		kind: "proxy",
		title: "Get Content",
		description:
			"Get a single content item by ID or slug. Returns full data including _rev token for concurrency.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_get.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "content_preview_url",
		kind: "proxy",
		title: "Create Signed Content Preview URL",
		description:
			"Create a short-lived signed URL that renders a content item's draft at its public route. " +
			"Omit pathPattern to use the collection URL pattern, including its {slug} placeholder. " +
			"Override only when the collection pattern does not resolve to the page route.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_preview_url.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_preview_url.output,
	},
	{
		name: "content_create",
		kind: "proxy",
		title: "Create Content",
		description:
			"Create a new content item. Use schema_get_collection to check field types. Items are 'draft' by default.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_create.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_create.output,
	},
	{
		name: "content_update",
		kind: "proxy",
		title: "Update Content",
		description:
			"Update an existing content item. Only include fields to change. Requires _rev from content_get; stale writes fail with CONFLICT. Published edits stay in a draft until content_publish. " +
			"seo, bylines, and publishedAt are first-class fields — no SQL fallback needed.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_update.input,
	},
	{
		name: "content_get_terms",
		kind: "proxy",
		title: "Get Content Terms",
		description: "Get taxonomy terms assigned to a content item.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_get_terms.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_get_terms.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "content_set_terms",
		kind: "proxy",
		title: "Set Content Terms",
		description:
			"Replace taxonomy terms assigned to a content item. Pass term IDs from taxonomy_list_terms.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_set_terms.input,
	},
	{
		name: "content_delete",
		kind: "proxy",
		title: "Delete Content (Trash)",
		description:
			"Soft-delete a content item by moving to trash. Can be restored with content_restore.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_delete.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "content_restore",
		kind: "proxy",
		title: "Restore Content",
		description:
			"Restore a soft-deleted content item from trash as a draft. Publish or schedule it separately to make it public.",
		annotations: { readOnlyHint: false, destructiveHint: false },
		input: CMS_PROXY_CONTENT_SCHEMAS.content_restore.input,
	},
	{
		name: "content_permanent_delete",
		kind: "proxy",
		title: "Permanently Delete Content",
		description:
			"Permanently and irreversibly delete a trashed item. Must be in trash first.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_permanent_delete.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "content_publish",
		kind: "proxy",
		title: "Publish Content",
		description:
			"Publish a content item, making it live. Creates a published revision from the draft. " +
			"Pass the _rev from content_get to reject a publish if the draft changed. " +
			"Pass publishedAt only to correct the publication timestamp with publish-any access; use content_schedule for future release.",
		annotations: { readOnlyHint: false, destructiveHint: true },
		input: CMS_PROXY_CONTENT_SCHEMAS.content_publish.input,
	},
	{
		name: "content_unpublish",
		kind: "proxy",
		title: "Unpublish Content",
		description:
			"Unpublish a content item, reverting to draft. No longer visible on the live site.",
		annotations: { readOnlyHint: false, destructiveHint: true },
		input: CMS_PROXY_CONTENT_SCHEMAS.content_unpublish.input,
	},
	{
		name: "content_schedule",
		kind: "proxy",
		title: "Schedule Content",
		description:
			"Schedule a content item for future publication at the specified ISO 8601 datetime.",
		annotations: { readOnlyHint: false, destructiveHint: true },
		input: CMS_PROXY_CONTENT_SCHEMAS.content_schedule.input,
	},
	{
		name: "content_unschedule",
		kind: "proxy",
		title: "Cancel Scheduled Publication",
		description: "Cancel a previously scheduled publication. Idempotent.",
		annotations: { readOnlyHint: false, destructiveHint: true },
		input: CMS_PROXY_CONTENT_SCHEMAS.content_unschedule.input,
	},
	{
		name: "content_compare",
		kind: "proxy",
		title: "Compare Live vs Draft",
		description:
			"Compare the published version with the current draft. Shows whether there are changes.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_compare.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_compare.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "content_discard_draft",
		kind: "proxy",
		title: "Discard Draft",
		description: "Discard draft changes and revert to last published version.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_discard_draft.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "content_list_trashed",
		kind: "proxy",
		title: "List Trashed Content",
		description: "List soft-deleted items in a collection's trash.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_list_trashed.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_list_trashed.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "content_duplicate",
		kind: "proxy",
		title: "Duplicate Content",
		description:
			"Create a copy of a content item as a draft with '(Copy)' appended to the title.",
		annotations: { readOnlyHint: false, destructiveHint: false },
		input: CMS_PROXY_CONTENT_SCHEMAS.content_duplicate.input,
	},
	{
		name: "content_translations",
		kind: "proxy",
		title: "Get Content Translations",
		description:
			"Get all locale variants of a content item. Only relevant when i18n is enabled.",
		input: CMS_PROXY_CONTENT_SCHEMAS.content_translations.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.content_translations.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "list_sections",
		kind: "proxy",
		title: "List Native Sections",
		description:
			"List reusable Emdash compositions with native search, source filters and pagination.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.list_sections.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.list_sections.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_section",
		kind: "proxy",
		title: "Get Native Section",
		description: "Read a reusable Emdash composition by slug.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.get_section.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.get_section.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "create_section",
		kind: "proxy",
		title: "Create Native Section",
		description:
			"Save a reusable composition in the native Emdash section library. This does not publish a page.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.create_section.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.create_section.output,
		annotations: { destructiveHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
	},
	{
		name: "update_section",
		kind: "proxy",
		title: "Update Native Section",
		description:
			"Update a reusable section. Existing page copies remain independent; publish page changes separately.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.update_section.input,
		output: CMS_PROXY_BLOCKS_SCHEMAS.update_section.output,
		annotations: { destructiveHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
	},
	{
		name: "delete_section",
		kind: "proxy",
		title: "Delete Native Section",
		description:
			"Remove a saved section from the library through native Emdash authorization.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.delete_section.input,
		annotations: { destructiveHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
	},
	{
		name: "set_content_blocks",
		kind: "proxy",
		title: "Set Native Content Blocks",
		description:
			"Save an ordered native blocks field as a draft with revision conflict detection. Preserve existing _key, _type and _version values; omit _key for new blocks. Native schemas validate fields and retained versions. Publish separately with content_publish.",
		input: CMS_PROXY_BLOCKS_SCHEMAS.set_content_blocks.input,
		annotations: { destructiveHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
		execute: (ctx, args) =>
			callCmsRest(ctx, "content_update", {
				collection: args.collection,
				id: args.id,
				_rev: args._rev,
				data: { [String(args.field)]: args.blocks },
			}),
	},
	{
		name: "list_redirects",
		kind: "proxy",
		title: "List Redirect Rules",
		description:
			"List the site's Emdash redirect rules with hit counts, filters and pagination. loopRedirectIds names rules that form a redirect loop. Requires Emdash editor access.",
		input: CMS_PROXY_SITE_SCHEMAS.list_redirects.input,
		output: CMS_PROXY_SITE_SCHEMAS.list_redirects.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_redirect",
		kind: "proxy",
		title: "Get Redirect Rule",
		description: "Read one Emdash redirect rule by ID.",
		input: CMS_PROXY_SITE_SCHEMAS.get_redirect.input,
		output: CMS_PROXY_SITE_SCHEMAS.get_redirect.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "create_redirect",
		kind: "proxy",
		title: "Create Redirect Rule",
		description:
			"Add an Emdash redirect rule that the live site applies before rendering: 301/302/307/308 send visitors to destination; 410/451 answer with that status. Takes effect without a theme deploy. Requires Emdash admin access.",
		input: CMS_PROXY_SITE_SCHEMAS.create_redirect.input,
		output: CMS_PROXY_SITE_SCHEMAS.create_redirect.output,
		annotations: { destructiveHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
	},
	{
		name: "update_redirect",
		kind: "proxy",
		title: "Update Redirect Rule",
		description:
			"Change an Emdash redirect rule's source, destination, status, group or enabled flag. Send only the fields to change. Requires Emdash admin access.",
		input: CMS_PROXY_SITE_SCHEMAS.update_redirect.input,
		output: CMS_PROXY_SITE_SCHEMAS.update_redirect.output,
		annotations: { destructiveHint: true, idempotentHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
	},
	{
		name: "delete_redirect",
		kind: "proxy",
		title: "Delete Redirect Rule",
		description:
			"Remove an Emdash redirect rule; its source path then renders normally or returns 404. Requires Emdash admin access.",
		input: CMS_PROXY_SITE_SCHEMAS.delete_redirect.input,
		annotations: { destructiveHint: true },
		policy: { riskTier: "high_impact_write", blastRadius: "tenant" },
	},
	{
		name: "list_404_log",
		kind: "proxy",
		title: "List 404 Log",
		description:
			"List recent requests the live site answered with 404, newest first, with referrer and user agent. Requires Emdash editor access.",
		input: CMS_PROXY_SITE_SCHEMAS.list_404_log.input,
		output: CMS_PROXY_SITE_SCHEMAS.list_404_log.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_404_summary",
		kind: "proxy",
		title: "Get 404 Summary",
		description:
			"Group the 404 log by path with hit count, last seen time and top referrer, most frequent first. Use it to choose which paths need redirect rules.",
		input: CMS_PROXY_SITE_SCHEMAS.get_404_summary.input,
		output: CMS_PROXY_SITE_SCHEMAS.get_404_summary.output,
		annotations: { readOnlyHint: true },
	},
];
