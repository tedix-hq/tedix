import {
	callCmsFormsTool,
	completeExistingCmsSetup,
} from "./cms-proxy-admin-tools";
import {
	pluginList,
	pluginUpdates,
	registryStatus,
} from "./cms-proxy-plugin-status";
import { menuSetItems } from "./cms-proxy-menu-items";
import { CMS_PROXY_CONTENT_SCHEMAS } from "./cms-proxy-content-schemas";
import { CMS_PROXY_SITE_SCHEMAS } from "./cms-proxy-site-schemas";
import { CMS_PROXY_THEME_SCHEMAS } from "./cms-proxy-theme-schemas";
import type { ProxyToolSpec } from "./cms-tool-factories";

export const SITE_SETTINGS_TOOL_SPECS: readonly ProxyToolSpec[] = [
	{
		name: "menu_list",
		kind: "proxy",
		title: "List Menus",
		description:
			"List navigation menus. Pass locale on multi-locale sites to inspect one locale.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_list.input,
		output: CMS_PROXY_SITE_SCHEMAS.menu_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "menu_get",
		kind: "proxy",
		title: "Get Menu with Items",
		description: "Get a menu by name with all its ordered items.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_get.input,
		output: CMS_PROXY_SITE_SCHEMAS.menu_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "menu_translations",
		kind: "proxy",
		title: "List Menu Translations",
		description:
			"List every locale variant of a menu in its translation group.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_translations.input,
		output: CMS_PROXY_SITE_SCHEMAS.menu_translations.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "menu_create",
		kind: "proxy",
		title: "Create Menu",
		description: "Create a new navigation menu. Add items with menu_set_items.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_create.input,
	},
	{
		name: "menu_update",
		kind: "proxy",
		title: "Update Menu",
		description: "Update a menu's label. The name cannot be changed.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_update.input,
	},
	{
		name: "menu_delete",
		kind: "proxy",
		title: "Delete Menu",
		description: "Delete a menu and all its items.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_delete.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "menu_set_items",
		kind: "proxy",
		title: "Set Menu Items",
		description:
			"Replace the entire item list of a menu. Atomic (single upstream transaction via the native Emdash " +
			"MCP tool) when the org's Emdash service PAT is provisioned; otherwise decomposed into delete+create " +
			"with best-effort restore. Items are ordered by array position. Use parentIndex for nesting.",
		input: CMS_PROXY_SITE_SCHEMAS.menu_set_items.input,
		execute: async (ctx, args) => menuSetItems(ctx, args),
	},
	{
		name: "revision_list",
		kind: "proxy",
		title: "List Revisions",
		description: "List revision history for a content item. Newest first.",
		input: CMS_PROXY_CONTENT_SCHEMAS.revision_list.input,
		output: CMS_PROXY_CONTENT_SCHEMAS.revision_list.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "revision_restore",
		kind: "proxy",
		title: "Restore Revision",
		description:
			"Restore a content item to a previous revision. Use cms_*.content_publish after to make it live.",
		input: CMS_PROXY_CONTENT_SCHEMAS.revision_restore.input,
	},
	{
		name: "settings_get",
		kind: "proxy",
		title: "Get Site Settings",
		description:
			"Get all site-wide settings (title, tagline, logo, favicon, URL, social, SEO).",
		input: CMS_PROXY_SITE_SCHEMAS.settings_get.input,
		output: CMS_PROXY_SITE_SCHEMAS.settings_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "settings_update",
		kind: "proxy",
		title: "Update Site Settings",
		description:
			"Partial update of native Emdash site settings. Configure tenant branding through cms_*.settings_update: upload/select local media first, then pass logo, favicon, or seo.defaultOgImage as { mediaId, alt? }.",
		input: CMS_PROXY_SITE_SCHEMAS.settings_update.input,
	},
	{
		name: "registry_status",
		kind: "proxy",
		title: "Get Plugin Registry Status",
		description:
			"Tenant plugin inventory and signed sandbox-canary proof state. Installation capability requires separate exact-site verification.",
		input: CMS_PROXY_THEME_SCHEMAS.registry_status.input,
		output: CMS_PROXY_THEME_SCHEMAS.registry_status.output,
		annotations: { readOnlyHint: true },
		execute: async (ctx) => registryStatus(ctx),
	},
	{
		name: "plugin_list",
		kind: "proxy",
		title: "List Plugins",
		description:
			"List native Emdash plugins for the tenant, including configured, marketplace, and registry-source plugins.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_list.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_list.output,
		annotations: { readOnlyHint: true },
		execute: async (ctx, args) => pluginList(ctx, args),
	},
	{
		name: "plugin_get",
		kind: "proxy",
		title: "Get Plugin",
		description: "Get native Emdash plugin details by plugin id.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_get.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "plugin_updates",
		kind: "proxy",
		title: "List Plugin Updates",
		description:
			"Check native Emdash marketplace and registry plugin updates for this tenant.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_updates.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_updates.output,
		annotations: { readOnlyHint: true },
		execute: async (ctx) => pluginUpdates(ctx),
	},
	{
		name: "plugin_enable",
		kind: "proxy",
		title: "Enable Plugin",
		description:
			"Enable an installed native Emdash plugin. Requires plugins:manage permission.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_enable.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_enable.output,
		annotations: { destructiveHint: true },
	},
	{
		name: "plugin_disable",
		kind: "proxy",
		title: "Disable Plugin",
		description:
			"Disable an installed native Emdash plugin. Requires plugins:manage permission.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_disable.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_disable.output,
		annotations: { destructiveHint: true },
	},
	{
		name: "set_plugin_mcp",
		kind: "operatorRest",
		title: "Set Plugin MCP Consent",
		description:
			"Enable or revoke native plugin MCP consent after reviewing its declared tools. Requires content admin and native plugins:manage permission.",
		input: CMS_PROXY_THEME_SCHEMAS.set_plugin_mcp.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "complete_existing_setup",
		kind: "proxy",
		title: "Complete Existing Site Onboarding",
		description:
			"Complete native onboarding for an already populated CMS site without applying a seed. Requires content admin and native settings:manage permission; preserves the acting human. Refuses unfinished wizard state and empty sites.",
		input: CMS_PROXY_SITE_SCHEMAS.complete_existing_setup.input,
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
		},
		execute: async (ctx) => completeExistingCmsSetup(ctx),
	},
	{
		name: "list_forms",
		kind: "proxy",
		title: "list_forms",
		description:
			"Call the fixed native Forms private REST operation with its native input contract. Requires content admin and native plugins:manage permission; preserves the acting human. Native handlers validate arguments. This does not execute via native MCP.",
		input: CMS_PROXY_SITE_SCHEMAS.list_forms.input,
		annotations: { readOnlyHint: true, destructiveHint: false },
		execute: async (ctx, args) => callCmsFormsTool(ctx, "list_forms", args),
	},
	{
		name: "create_form",
		kind: "proxy",
		title: "create_form",
		description:
			"Call the fixed native Forms private REST operation with its native input contract. Requires content admin and native plugins:manage permission; preserves the acting human. Native handlers validate arguments. This does not execute via native MCP.",
		input: CMS_PROXY_SITE_SCHEMAS.create_form.input,
		annotations: { readOnlyHint: false, destructiveHint: true },
		execute: async (ctx, args) => callCmsFormsTool(ctx, "create_form", args),
	},
	{
		name: "update_form",
		kind: "proxy",
		title: "update_form",
		description:
			"Call the fixed native Forms private REST operation with its native input contract. Requires content admin and native plugins:manage permission; preserves the acting human. Native handlers validate arguments. This does not execute via native MCP.",
		input: CMS_PROXY_SITE_SCHEMAS.update_form.input,
		annotations: { readOnlyHint: false, destructiveHint: true },
		execute: async (ctx, args) => callCmsFormsTool(ctx, "update_form", args),
	},
	{
		name: "list_form_submissions",
		kind: "proxy",
		title: "list_form_submissions",
		description:
			"Call the fixed native Forms private REST operation with its native input contract. Requires content admin and native plugins:manage permission; preserves the acting human. Native handlers validate arguments. This does not execute via native MCP.",
		input: CMS_PROXY_SITE_SCHEMAS.list_form_submissions.input,
		annotations: { readOnlyHint: true, destructiveHint: false },
		execute: async (ctx, args) =>
			callCmsFormsTool(ctx, "list_form_submissions", args),
	},
	{
		name: "get_form_submission",
		kind: "proxy",
		title: "get_form_submission",
		description:
			"Call the fixed native Forms private REST operation with its native input contract. Requires content admin and native plugins:manage permission; preserves the acting human. Native handlers validate arguments. This does not execute via native MCP.",
		input: CMS_PROXY_SITE_SCHEMAS.get_form_submission.input,
		annotations: { readOnlyHint: true, destructiveHint: false },
		execute: async (ctx, args) =>
			callCmsFormsTool(ctx, "get_form_submission", args),
	},
	{
		name: "plugin_settings_get",
		kind: "proxy",
		title: "Get Plugin Settings",
		description:
			"Read a plugin's settings schema and values. Emdash omits secret values and returns only secretsSet booleans. Requires plugins:manage permission.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_settings_get.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_settings_get.output,
		annotations: { readOnlyHint: true },
	},
	{
		name: "plugin_settings_update",
		kind: "proxy",
		title: "Update Plugin Settings",
		description:
			"Update only supplied plugin settings. Set a value to null to clear it. Secret values are write-only and omitted from the Emdash response. Requires plugins:manage permission.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_settings_update.input,
		output: CMS_PROXY_THEME_SCHEMAS.plugin_settings_update.output,
		annotations: { destructiveHint: true },
	},
	{
		name: "plugin_verify",
		kind: "proxy",
		title: "Verify Registry Plugin",
		description:
			"Verify a signed Emdash registry release and inspect its declared access, public routes, MCP tools, and record CIDs before installation.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_verify.input,
		annotations: { readOnlyHint: true },
	},
	{
		name: "plugin_install",
		kind: "proxy",
		title: "Install Registry Plugin",
		description:
			"Install a verified Emdash registry release by publisher DID and package slug. Requires native plugins:manage permission and exact acknowledgements from plugin_verify, including both signed record CIDs.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_install.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "plugin_update",
		kind: "proxy",
		title: "Update Plugin",
		description:
			"Update a marketplace or registry-source Emdash plugin. Pass source='registry' for registry plugins; use confirm flags only after reviewing returned escalation details.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_update.input,
		annotations: { destructiveHint: true },
	},
	{
		name: "plugin_uninstall",
		kind: "proxy",
		title: "Uninstall Plugin",
		description:
			"Uninstall a marketplace or registry-source Emdash plugin. Use deleteData only when plugin-owned data should be removed too.",
		input: CMS_PROXY_THEME_SCHEMAS.plugin_uninstall.input,
		annotations: { destructiveHint: true },
	},
];
