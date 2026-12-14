import { mediaToFieldValue, mediaUpload } from "./cms-proxy-media";
import { CMS_PROXY_MEDIA_SCHEMAS } from "./cms-proxy-media-schemas";
import { mediaUsageAdminTool, type ProxyToolSpec } from "./cms-tool-factories";

export const MEDIA_TOOL_SPECS: readonly ProxyToolSpec[] = [
	{
		name: "media_list",
		kind: "mediaUsageRead",
		title: "List Media",
		description:
			"List uploaded media files with optional MIME type, folder, and coverage-aware usage filtering.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_list.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.media_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "list_media_folders",
		kind: "proxy",
		title: "List Media Folders",
		description: "List native Emdash media folders with search and pagination.",
		input: CMS_PROXY_MEDIA_SCHEMAS.list_media_folders.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.list_media_folders.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_media_folder",
		kind: "proxy",
		title: "Get Media Folder",
		description: "Read one native Emdash media folder by ID.",
		input: CMS_PROXY_MEDIA_SCHEMAS.get_media_folder.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.get_media_folder.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "create_media_folder",
		kind: "proxy",
		title: "Create Media Folder",
		description: "Create a native Emdash media folder.",
		input: CMS_PROXY_MEDIA_SCHEMAS.create_media_folder.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.create_media_folder.output,
	},
	{
		name: "rename_media_folder",
		kind: "proxy",
		title: "Rename Media Folder",
		description:
			"Rename a native Emdash media folder without moving its media.",
		input: CMS_PROXY_MEDIA_SCHEMAS.rename_media_folder.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.rename_media_folder.output,
	},
	{
		name: "delete_media_folder",
		kind: "proxy",
		title: "Delete Media Folder",
		description:
			"Delete a folder. Its media return to the unfiled library with their IDs and files retained.",
		input: CMS_PROXY_MEDIA_SCHEMAS.delete_media_folder.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "media_create",
		kind: "proxy",
		title: "Register Uploaded Media",
		description:
			"Register a media file already uploaded to storage. For binary uploads use the signed-upload flow.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_create.input,
	},
	{
		name: "media_get",
		kind: "mediaUsageRead",
		title: "Get Media Item",
		description:
			"Get details of a single media file by ID, optionally with its coverage-aware usage count.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_get.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.media_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "get_media_usage",
		kind: "mediaUsageRead",
		title: "Get Media Usage",
		description:
			"List content references and site settings that select one media item. The index coverage is reported separately; counts are advisory and do not cover custom HTML or external references. Requires draft-read authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.get_media_usage.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.get_media_usage.output,
		annotations: { readOnlyHint: true },
		upstreamName: "media_usage_details",
	},
	{
		name: "get_media_usage_activation",
		kind: "proxy",
		title: "Get Media Usage Activation",
		description:
			"Read Emdash media usage capture activation state before interpreting index progress. Requires platform admin authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.get_media_usage_activation.input,
		annotations: { readOnlyHint: true },
		execute: async (ctx) =>
			mediaUsageAdminTool(ctx, "media_usage_activation")({}),
	},
	{
		name: "activate_media_usage",
		kind: "mediaUsageAdmin",
		title: "Activate Media Usage Capture",
		description:
			"Advance Emdash media usage capture by one collection. Only assert writersDrained after all content, schema, revision, import, and repair writers have stopped and in-flight writes have finished. Activation temporarily fences tenant writes and cannot be undone. Requires platform admin authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.activate_media_usage.input,
		annotations: { destructiveHint: true },
		upstreamName: "media_usage_activate",
	},
	{
		name: "get_media_usage_progress",
		kind: "proxy",
		title: "Get Media Usage Index Progress",
		description:
			"Read native Emdash media usage indexing progress after activation reaches active. Requires platform admin authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.get_media_usage_progress.input,
		annotations: { readOnlyHint: true },
		execute: async (ctx) =>
			mediaUsageAdminTool(ctx, "media_usage_progress")({}),
	},
	{
		name: "list_collection_deletions",
		kind: "mediaUsageAdmin",
		title: "List Collection Deletions",
		description:
			"Read one bounded page of native Emdash collection deletion work, including lease and error metadata. Requires platform admin authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.list_collection_deletions.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.list_collection_deletions.output,
		annotations: { readOnlyHint: true },
		upstreamName: "media_usage_collection_deletions",
	},
	{
		name: "advance_media_usage_index",
		kind: "proxy",
		title: "Advance Media Usage Index",
		description:
			"Run one bounded Emdash media usage maintenance step after activation begins; inspect activation, progress, and nextRequestInMs before repeating. Requires platform admin authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.advance_media_usage_index.input,
		execute: async (ctx) =>
			mediaUsageAdminTool(ctx, "media_usage_progress_advance")({}),
	},
	{
		name: "repair_media_usage",
		kind: "operatorRest",
		title: "Repair Media Usage Index",
		description:
			"Rebuild the native Emdash media usage index for one collection or all collections. Inspect the returned complete, partial, failed, or stale status before relying on usage protection. Requires content-write plus settings-admin, content-admin, or platform-admin authority.",
		input: CMS_PROXY_MEDIA_SCHEMAS.repair_media_usage.input,
		annotations: { destructiveHint: true },
		upstreamName: "media_usage_repair",
	},
	{
		name: "media_update",
		kind: "proxy",
		title: "Update Media Metadata",
		description:
			"Update alt text, caption, dimensions, or folder of an uploaded media file. Use null or 'unfiled' to move it to the Main library.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_update.input,
	},
	{
		name: "media_delete",
		kind: "proxy",
		title: "Delete Media",
		description:
			"Permanently delete a media file. Content referencing it will have broken references.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_delete.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "media_upload",
		kind: "proxy",
		title: "Upload Media",
		description:
			"Upload media from base64 bytes. Forwards to the tenant's native Emdash MCP " +
			"media_upload (MIME allowlist, 50MB default limit, content-hash dedupe, " +
			"image enrichment) when the org's Emdash service PAT is provisioned; base64 uploads without a PAT " +
			"use the authenticated multipart REST route with the same pipeline. Returns the stable media item " +
			"for media_to_field_value.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_upload.input,
		execute: async (ctx, args) => mediaUpload(ctx, args),
	},
	{
		name: "media_search",
		kind: "proxy",
		title: "Search Media",
		description:
			"Search media with native Emdash q filtering. Optional mimeType filter (e.g. 'image/'). " +
			"Returns media items with the same shape as media_list.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_search.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.media_search.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "media_providers_list",
		kind: "proxy",
		title: "List Media Providers",
		description:
			"List external media providers configured for this CMS (Unsplash, Mux, Cloudinary, etc).",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_providers_list.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.media_providers_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "media_providers_browse",
		kind: "proxy",
		title: "Browse Media Provider",
		description:
			"Search/browse a specific external media provider. Returns provider items that can be " +
			"converted to a MediaValue via media_to_field_value (no upload required for hot-link providers).",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_providers_browse.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.media_providers_browse.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "media_to_field_value",
		kind: "proxy",
		title: "Build MediaValue for Content Field",
		description:
			"Reshape a media item (local or external) into the JSON MediaValue shape that Emdash " +
			"content fields expect. Pass mediaId for a local media item — the tool fetches it and " +
			"builds the value with provider='local'. Or pass providerId + providerItemId for an " +
			"external provider reference (no DB lookup). The returned object is ready to drop into " +
			"content_update.data.{fieldName}.",
		input: CMS_PROXY_MEDIA_SCHEMAS.media_to_field_value.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.media_to_field_value.output,
		annotations: { readOnlyHint: true },
		execute: async (ctx, args) => mediaToFieldValue(ctx, args),
	},
	{
		name: "search",
		kind: "proxy",
		title: "Search Content",
		description:
			"Full-text search across content collections. Returns collection, item ID, title, excerpt, and relevance score.",
		input: CMS_PROXY_MEDIA_SCHEMAS.search.input,
		output: CMS_PROXY_MEDIA_SCHEMAS.search.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "configure_search",
		kind: "proxy",
		title: "Configure Collection Search",
		description:
			"Enable or disable native full-text search for a collection. Enable after creating searchable fields to initialize and populate the index. Disabling removes the search index, preserving content. Requires native search:manage permission.",
		input: CMS_PROXY_MEDIA_SCHEMAS.configure_search.input,
		annotations: { readOnlyHint: false, destructiveHint: true },
	},
];
