import {
	CATALOG_STATS_LAYOUT,
	CATALOG_HEALTH_SUMMARY_LAYOUT,
	CATALOG_SYNC_LOGS_LAYOUT,
	CATALOG_TOOL_TESTS_LAYOUT,
	CATALOG_TOOL_TEST_STATS_LAYOUT,
	CATALOG_DRIFT_REPORTS_LAYOUT,
} from "./platform-widgets-catalog";
import { OPENAPI_IMPORT_PREVIEW_LAYOUT } from "./platform-widgets-openapi";

export const EXTERNAL_AGENT_IDENTITY_TOOLS = [
	// External-agent identity lifecycle. Session bootstrap remains a dedicated
	// edge exchange and internal session resolution/attribution are never tools.
	{
		toolId: "create_external_agent_principal",
		endpoint: "externalAgentIdentity/createPrincipal",
		kind: "write",
	},
	{
		toolId: "record_external_agent_knowledge_checkpoint",
		endpoint: "externalAgentIdentity/recordKnowledgeCheckpoint",
		kind: "write",
	},
	{
		toolId: "record_external_agent_knowledge_disposition",
		endpoint: "externalAgentIdentity/recordKnowledgeDisposition",
		kind: "write",
	},
	{
		toolId: "end_external_agent_session",
		endpoint: "externalAgentIdentity/endSession",
		kind: "destructive",
	},
	{
		toolId: "retire_abandoned_external_agent_session",
		endpoint: "externalAgentIdentity/retireAbandonedSession",
		kind: "destructive",
	},
	{
		toolId: "revoke_external_agent_mcp_credential",
		endpoint: "externalAgentIdentity/revokeMcpCredential",
		kind: "destructive",
	},
	{
		toolId: "list_stale_external_agent_knowledge_sessions",
		endpoint: "externalAgentIdentity/listStaleKnowledgeSessions",
		kind: "read",
	},
] as const;

export const CATALOG_TOOLS = [
	// Catalog lifecycle.
	{ toolId: "list_catalog_apps", endpoint: "catalog/list", kind: "read" },
	{ toolId: "get_catalog_app", endpoint: "catalog/getBySlug", kind: "read" },
	{
		toolId: "get_catalog_categories",
		endpoint: "catalog/getCategories",
		kind: "read",
	},
	{
		toolId: "get_catalog_stats",
		endpoint: "catalog/getStats",
		kind: "read",
		widget: {
			layoutId: "catalog-stats",
			description: "Catalog stats summary with source breakdown.",
			layoutSpec: CATALOG_STATS_LAYOUT,
		},
	},
	{
		toolId: "get_catalog_health_summary",
		endpoint: "catalog/getHealthSummary",
		kind: "read",
		widget: {
			layoutId: "catalog-health-summary",
			description:
				"Catalog health, scan backlog, and persisted MCP protocol-era inventory for compatibility removal decisions.",
			layoutSpec: CATALOG_HEALTH_SUMMARY_LAYOUT,
		},
	},
	{
		toolId: "get_catalog_sync_logs",
		endpoint: "catalog/getSyncLogs",
		kind: "read",
		widget: {
			layoutId: "catalog-sync-logs",
			description: "Recent catalog sync workflow logs.",
			layoutSpec: CATALOG_SYNC_LOGS_LAYOUT,
		},
	},
	{
		toolId: "trigger_catalog_sync",
		endpoint: "catalog/triggerSync",
		kind: "write",
	},
	{
		toolId: "sync_claude_registry",
		endpoint: "catalog/syncClaudeRegistry",
		kind: "write",
	},
	{
		toolId: "trigger_catalog_scan",
		endpoint: "catalog/triggerScan",
		kind: "write",
	},
	{
		toolId: "install_catalog_app",
		endpoint: "catalog/installFromCatalog",
		kind: "write",
	},
	{
		toolId: "create_mcp_connection_provider",
		endpoint: "connections/createProviderFromMcp",
		kind: "write",
		description:
			"Provision or update a Descope AIH outbound connection provider from a catalog MCP app or upstream MCP endpoint. OAuth apps discover protected-resource and authorization-server metadata, scopes, and resource parameters automatically and prefer client ID metadata documents; an upstream that only offers Dynamic Client Registration needs dcrException { justification, reviewBy }. API-key apps create a Custom API Key connection provider.",
	},
	{
		toolId: "create_connection_provider",
		endpoint: "connections/createProvider",
		kind: "write",
		description:
			"Create a governed OAuth or API-key provider with explicit configuration. Use only when upstream discovery cannot safely provision the provider; client secrets are accepted only for secure storage and are never returned.",
	},
	{
		toolId: "record_connection_provider_registration",
		endpoint: "connections/recordProviderRegistration",
		kind: "write",
		description:
			"Record how an existing outbound provider's OAuth client was obtained (cimd, dcr_managed, dcr_direct or pre_registered) when it predates provenance recording. The live Descope app shape must agree. A Dynamic Client Registration provenance needs dcrException { justification, reviewBy } with a review date at most a year out. Nothing is re-registered.",
	},
	{
		toolId: "initiate_connection",
		endpoint: "connections/initiateConnection",
		kind: "write",
		description:
			"Create a Descope OAuth authorization URL for an outbound connection provider. Use this after provisioning an OAuth provider to let an operator or tenant admin complete the interactive grant; no credential or token is returned.",
	},
	{
		toolId: "store_connection_api_key",
		endpoint: "connections/storeApiKey",
		kind: "write",
		description:
			"Upload a tenant-scoped or user-scoped API key/PAT credential into Descope AIH Token Vault for an outbound connection provider. Provider-specific credentialFields are composed server-side; the secret is never returned.",
	},
	{
		toolId: "list_descope_aih_mcp_servers",
		endpoint: "descopeAih/listMcpServers",
		kind: "read",
		description:
			"List Descope Agentic Identity Hub MCP servers registered for this project, including approved scopes and AIH metadata.",
	},
	{
		toolId: "load_descope_aih_mcp_server",
		endpoint: "descopeAih/loadMcpServer",
		kind: "read",
		description:
			"Load one Descope Agentic Identity Hub MCP server by resource id.",
	},
	{
		toolId: "search_descope_aih_mcp_clients",
		endpoint: "descopeAih/searchMcpClients",
		kind: "read",
		description:
			"Search Descope AIH MCP server clients for a server. Use this to inspect Codex/Claude/tedi client scopes, tags, and verification state.",
	},
	{
		toolId: "audit_descope_aih_drift",
		endpoint: "descopeAih/auditDrift",
		kind: "read",
		description:
			"Read-only drift audit comparing Descope AIH MCP servers, MCP clients, outbound apps, tenants, roles, and Tedix D1 references.",
	},
	{
		toolId: "repair_stale_descope_fga_relation",
		endpoint: "descopeAih/repairStaleFgaRelation",
		kind: "destructive",
		description:
			"Delete one exact Descope FGA relation only after proving its referenced app no longer exists in D1. Defaults to dryRun=true.",
	},
	{
		toolId: "repair_descope_devtool_dcr_clients",
		endpoint: "descopeAih/repairDevtoolDcrClients",
		kind: "destructive",
		description:
			"Repair/tag/scope devtool DCR clients such as Codex on a Descope AIH MCP server. Defaults to dryRun=true; pass dryRun=false to mutate client scopes/tags.",
	},
	{
		toolId: "update_descope_aih_mcp_client",
		endpoint: "descopeAih/updateMcpClient",
		kind: "write",
		description:
			"Update a Descope AIH MCP server client scopes/tags/callback metadata. Use narrowly; prefer repair_descope_devtool_dcr_clients for Codex/Claude DCR repairs.",
	},
	{
		toolId: "delete_descope_aih_mcp_client",
		endpoint: "descopeAih/deleteMcpClient",
		kind: "destructive",
		description:
			"Delete a Descope AIH MCP server client by id. Use only for stale duplicate DCR/debug clients after audit.",
	},
	{
		toolId: "get_app_changelog",
		endpoint: "catalog/getAppChangelog",
		kind: "read",
	},
	{
		toolId: "get_recent_catalog_changes",
		endpoint: "catalog/getRecentChanges",
		kind: "read",
	},
	{
		toolId: "run_catalog_test",
		endpoint: "catalog/triggerToolTest",
		kind: "write",
	},
	{
		toolId: "get_tool_tests",
		endpoint: "catalog/getToolTests",
		kind: "read",
		widget: {
			layoutId: "catalog-tool-tests",
			description: "Catalog MCP tool test history.",
			layoutSpec: CATALOG_TOOL_TESTS_LAYOUT,
		},
	},
	{
		toolId: "get_tool_test_stats",
		endpoint: "catalog/getToolTestStats",
		kind: "read",
		widget: {
			layoutId: "catalog-tool-test-stats",
			description: "Catalog MCP tool test coverage and pass-rate summary.",
			layoutSpec: CATALOG_TOOL_TEST_STATS_LAYOUT,
		},
	},
	{
		toolId: "get_drift_reports",
		endpoint: "catalog/getDriftReports",
		kind: "read",
		widget: {
			layoutId: "catalog-drift-reports",
			description: "Catalog drift reports table.",
			layoutSpec: CATALOG_DRIFT_REPORTS_LAYOUT,
		},
	},
	{
		toolId: "backfill_tool_provenance",
		endpoint: "catalog/backfillToolProvenance",
		kind: "write",
	},
	{
		toolId: "check_catalog_integrity",
		endpoint: "catalog/checkIntegrity",
		kind: "write",
	},
	{
		toolId: "propagate_tools",
		endpoint: "catalog/propagateTools",
		kind: "write",
	},
	{
		toolId: "create_base_app_from_catalog",
		endpoint: "catalog/createBaseAppFromCatalog",
		kind: "write",
	},
	{
		toolId: "sync_catalog_tools_to_app",
		endpoint: "catalog/syncCatalogToolsToApp",
		kind: "write",
	},
	{
		toolId: "install_tenant_mcp_app",
		endpoint: "tenantCatalog/installTenantMcpApp",
		kind: "write",
		description:
			"Install a prepared MCP product such as Docs into this tenant's own Unified gateway. Creates or reuses an org-owned proxy and never grants fleet catalog authority.",
	},
	{
		toolId: "create_tenant_openapi_mcp_app",
		endpoint: "catalog/createTenantOpenApiMcpApp",
		kind: "write",
	},
	{
		toolId: "preview_openapi_import",
		endpoint: "tenantCatalog/previewOpenApiImport",
		kind: "read",
		widget: {
			layoutId: "openapi-import-preview",
			description: "OpenAPI import dry-run summary and planned tool changes.",
			layoutSpec: OPENAPI_IMPORT_PREVIEW_LAYOUT,
		},
	},
	{
		toolId: "run_openapi_import",
		endpoint: "catalog/runOpenApiImport",
		kind: "write",
	},
	{
		toolId: "reconcile_app",
		endpoint: "catalog/reconcileApp",
		kind: "write",
	},
	{
		toolId: "update_catalog_app",
		endpoint: "catalog/updateApp",
		kind: "write",
	},
	{
		toolId: "update_catalog_store_listing",
		endpoint: "catalog/updateStoreListing",
		kind: "write",
	},
	{
		toolId: "delete_catalog_app",
		endpoint: "catalog/deleteApp",
		kind: "destructive",
	},
	{
		toolId: "create_catalog_app",
		endpoint: "catalog/createFromEndpoint",
		kind: "write",
	},
] as const;
