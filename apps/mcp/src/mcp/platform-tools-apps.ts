import {
	APPS_LIST_LAYOUT,
	MCP_PROTOCOL_PROBE_LAYOUT,
} from "./platform-tool-widgets";

export const APP_AND_SITE_TOOLS = [
	// App and tool management.
	{
		toolId: "list_apps",
		endpoint: "apps/list",
		kind: "read",
		widget: {
			layoutId: "apps-list",
			description: "Platform apps table.",
			layoutSpec: APPS_LIST_LAYOUT,
		},
	},
	{ toolId: "get_app", endpoint: "apps/get", kind: "read" },
	{ toolId: "get_app_by_slug", endpoint: "apps/getBySlug", kind: "read" },
	{ toolId: "create_app", endpoint: "apps/create", kind: "write" },
	{
		toolId: "provision_app",
		endpoint: "apps/provision",
		kind: "write",
	},
	{ toolId: "update_app", endpoint: "apps/update", kind: "write" },
	{ toolId: "delete_app", endpoint: "apps/delete", kind: "destructive" },
	// Platform-admin cross-organization reference repair; dry run by default.
	{
		toolId: "backfill_aggregate_app_ids",
		endpoint: "apps/backfillAggregateAppIds",
		kind: "write",
		description:
			"Platform admin. Set appId on every aggregateApps entry that links only by slug, resolving the slug exactly as the gateway does. Unresolvable entries are reported, never dropped. Dry run unless dryRun is false; returns the per-row plan.",
	},
	{
		toolId: "rename_app_slug",
		endpoint: "apps/renameSlug",
		kind: "write",
		description:
			"Platform admin. Rename one app's slug in any organization and, in the same batch, update every aggregateApps entry that links to it by appId or old slug. Dry run unless dryRun is false; returns the per-row plan and any blockers.",
	},
	{
		toolId: "relink_connection_provider",
		endpoint: "apps/relinkConnectionProvider",
		kind: "write",
		description:
			"Platform admin. Replace connection provider id `from` with an existing `to` in app mcpConfig, aggregate entries, connection-auth tools and catalog scan connections. Never creates or deletes Descope apps. Dry run unless dryRun is false; returns the per-row plan.",
	},
	// Sites are deployed content surfaces, independent of MCP apps and gateways.
	{ toolId: "list_sites", endpoint: "sites/list", kind: "read" },
	{ toolId: "create_cms_site", endpoint: "sites/createCms", kind: "write" },
	{
		toolId: "begin_cms_domain",
		endpoint: "sites/beginCmsDomain",
		kind: "write",
	},
	{ toolId: "get_cms_domain", endpoint: "sites/getCmsDomain", kind: "read" },
	{
		toolId: "verify_cms_domain",
		endpoint: "sites/verifyCmsDomain",
		kind: "write",
	},
	{
		toolId: "remove_cms_domain",
		endpoint: "sites/removeCmsDomain",
		kind: "destructive",
	},
	{
		toolId: "get_site_recovery_manifest",
		endpoint: "sites/getRecoveryManifest",
		kind: "read",
	},
	{
		toolId: "set_site_lifecycle",
		endpoint: "sites/setLifecycle",
		kind: "write",
	},
	{
		toolId: "get_site_reconciliation",
		endpoint: "sites/getReconciliation",
		kind: "read",
	},
	{
		toolId: "run_site_reconciliation",
		endpoint: "sites/runReconciliation",
		kind: "write",
	},
	{
		toolId: "get_site_deprovision_plan",
		endpoint: "sites/getDeprovisionPlan",
		kind: "read",
	},
	{
		toolId: "get_site_deprovision_status",
		endpoint: "sites/getDeprovisionStatus",
		kind: "read",
	},
	{
		toolId: "deprovision_site",
		endpoint: "sites/deprovision",
		kind: "destructive",
	},
	{
		toolId: "read_cms_content_rows",
		endpoint: "sites/readCmsContentRows",
		kind: "read",
		description:
			"Platform admin. Read a CMS site's content tables straight from storage, for a site whose bundle cannot serve its own export. Without table it returns the content tables and their row counts; with table it returns up to 50 rows from offset.",
	},
	{
		toolId: "recover_deleted_cms_data",
		endpoint: "sites/recoverDeletedCmsData",
		kind: "write",
		description:
			"Platform admin. Restore the content database of a CMS site this organization deprovisioned, from the provider's 30-day history, to one minute before the deprovision was requested. Refused when the database holds content. Run it before recreating the site with the same slug; media, bundles and the site record are not restored.",
	},
	{
		toolId: "repair_cms_media",
		endpoint: "sites/repairCmsMedia",
		kind: "write",
	},
	{
		toolId: "move_cms_site",
		endpoint: "sites/moveCms",
		kind: "destructive",
		description:
			"Platform admin. Move a CMS site from this organization to targetOrganizationId. The public site keeps serving; its authoring app is recreated in the target, so editors must be members of the target organization afterwards. confirmation is the site slug. Safe to call again if a call stopped halfway.",
	},
	{
		toolId: "get_app_integrations",
		endpoint: "apps/getIntegrations",
		kind: "read",
	},
	{
		toolId: "get_app_scope_manifest",
		endpoint: "apps/getScopeManifest",
		kind: "read",
	},
	{ toolId: "list_app_tools", endpoint: "appTools/list", kind: "read" },
	{ toolId: "get_app_tool", endpoint: "appTools/get", kind: "read" },
	{ toolId: "create_app_tool", endpoint: "appTools/create", kind: "write" },
	{ toolId: "update_app_tool", endpoint: "appTools/update", kind: "write" },
	{
		toolId: "delete_app_tool",
		endpoint: "appTools/delete",
		kind: "destructive",
	},
	{ toolId: "enable_app_tool", endpoint: "appTools/enable", kind: "write" },
	{ toolId: "disable_app_tool", endpoint: "appTools/disable", kind: "write" },
	{ toolId: "reorder_app_tools", endpoint: "appTools/reorder", kind: "write" },
	{
		toolId: "preflight_app_tool",
		endpoint: "appTools/preflight",
		kind: "read",
	},
	{
		toolId: "run_mcp_protocol_probe",
		endpoint: "mcpHealth/run",
		kind: "read",
		description:
			"Run a stateless 2026 protocol probe against an app server: server/discover, Tasks expectation, cache hints, schema shape, resource templates, and missing-resource error semantics.",
		widget: {
			layoutId: "mcp-protocol-probe",
			description: "MCP protocol probe result with pass/fail checks.",
			layoutSpec: MCP_PROTOCOL_PROBE_LAYOUT,
		},
	},

	// SEO / Google Search Console discovery metrics.
	{
		toolId: "research_keywords",
		endpoint: "seo/researchKeywords",
		kind: "read",
		description:
			"Research normalized keyword opportunities for a tenant app. This calls a paid external SEO provider and returns an exact provider-cost receipt.",
	},
	{
		toolId: "get_serp_results",
		endpoint: "seo/getSerpResults",
		kind: "read",
		description:
			"Get normalized live Google SERP results for a keyword and market. This calls a paid external SEO provider and returns an exact provider-cost receipt.",
	},
	{
		toolId: "get_domain_overview",
		endpoint: "seo/getDomainOverview",
		kind: "read",
		description:
			"Get normalized organic visibility estimates for a domain and market. This calls a paid external SEO provider and returns an exact provider-cost receipt.",
	},
	{
		toolId: "get_backlinks_overview",
		endpoint: "seo/getBacklinksOverview",
		kind: "read",
		description:
			"Get normalized backlink and referring-domain metrics for a domain or page. This calls a paid external SEO provider and returns an exact provider-cost receipt.",
	},
	{
		toolId: "query_gsc_search_analytics",
		endpoint: "seo/querySearchAnalytics",
		kind: "read",
	},
	{
		toolId: "get_search_discovery_status",
		endpoint: "seo/getStatus",
		kind: "read",
	},
	{
		toolId: "list_gsc_sitemaps",
		endpoint: "seo/listSitemaps",
		kind: "read",
	},
	{
		toolId: "get_gsc_indexing_status",
		endpoint: "seo/getIndexingStatus",
		kind: "read",
	},
	{
		toolId: "configure_search_discovery",
		endpoint: "seo/configure",
		kind: "write",
	},
	{
		toolId: "register_google_property",
		endpoint: "seo/registerGoogleProperty",
		kind: "write",
		description:
			"Issue a Google Search Console verification token. Use verificationMethod=DNS_TXT for domain properties such as sc-domain:tedix.dev.",
	},
	{
		toolId: "verify_google_property",
		endpoint: "seo/verifyGoogle",
		kind: "write",
		description:
			"Claim Google Search Console ownership after the META tag or DNS TXT record is live.",
	},
	{
		toolId: "submit_google_sitemap",
		endpoint: "seo/submitSitemap",
		kind: "write",
	},
	{
		toolId: "delete_google_property",
		endpoint: "seo/deleteGoogleProperty",
		kind: "destructive",
	},
] as const;
