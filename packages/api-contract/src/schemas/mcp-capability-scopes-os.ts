import type {
	McpCapabilityScopeName,
	ToolAccessLevel,
} from "./mcp-capability-scopes";

/** Tedi workspace, app, connection, memory, observability and Tedix OS tools. */

export const OS_EXACT_TOOL_RULES: Record<string, McpCapabilityScopeName> = {
	create_rule: "mcp:memory",
	list_rules: "mcp:memory",
	get_rule: "mcp:memory",
	update_rule: "mcp:memory",
	retire_rule: "mcp:memory",
	restore_rule: "mcp:memory",
	approve_rule: "mcp:memory",
	// Installing creates an org app; the API authorizes it as an Apps create.
	install_catalog_app: "mcp:apps",
	list_os_app_operations: "mcp:apps",
	open_os_app: "mcp:apps",
	invoke_os_app_operation: "mcp:apps",
	move_os_conversation: "mcp:apps",
	read_workspace_chat_turn: "mcp:apps",
	read_agent_browser_chat: "mcp:apps",
	send_agent_browser_message: "mcp:apps",
	delete_agent_browser_chat: "mcp:apps",
	// A tedi's durable workspace and repository projection are part of operating
	// that tedi. These direct MCP tools do not share the `tedi_`
	// prefix, so the aggregate Code Mode gate otherwise fails closed before the
	// credential-bound tedi runtime can enforce its narrower per-tool scopes.
	repo_load: "mcp:tedis",
	clone_repo: "mcp:tedis",
	run_git: "mcp:tedis",
	repo_commit: "mcp:tedis",
	repo_commit_drain: "mcp:tedis",
	repo_commit_status: "mcp:tedis",
	artifact_list_files: "mcp:tedis",
	artifact_read_file: "mcp:tedis",
	artifact_write_file: "mcp:tedis",
	load_repo_files: "mcp:tedis",
	commit_repo: "mcp:tedis",
	drain_repo_commits: "mcp:tedis",
	get_repo_commit_status: "mcp:tedis",
	list_artifact_files: "mcp:tedis",
	read_artifact_file: "mcp:tedis",
	write_artifact_file: "mcp:tedis",
	run_computer_command: "mcp:tedis",
	list_computer_directory: "mcp:tedis",
	search_computer_files: "mcp:tedis",
	open_computer: "mcp:tedis",
	close_computer: "mcp:tedis",
	read_execution: "mcp:tedis",
	cancel_execution: "mcp:tedis",
	exec: "mcp:tedis",
	read: "mcp:tedis",
	write: "mcp:tedis",
	edit: "mcp:tedis",
	delete: "mcp:tedis",
	ls: "mcp:tedis",
	find: "mcp:tedis",
	grep: "mcp:tedis",
	// Structured repo-wide search (replaces grep/rg/find through exec). Every
	// workstation name listed in DOMAINLESS_WORKSTATION_TOOL_NAMES needs a rule
	// here, or resolving it throws "Missing MCP capability mapping".
	code_search: "mcp:tedis",

	get_tedi: "mcp:tedis",

	// This body-neutral aggregate tedi status tool has no tedi_ prefix. Keep it
	// explicit so Code Mode discovery cannot fail closed before the tedi can
	// inspect its own execution readiness.
	get_tedi_runtime_status: "mcp:tedis",
	// Tenant self-service connection management — org-scoped credential/provider
	// operations a human tenant admin should run without platform-wide authority.
	// These operations require the corresponding exact tenant-settings tier.
	// Platform authority does not substitute for tenant capability.
	create_mcp_connection_provider: "mcp:settings",
	create_connection_provider: "mcp:settings",
	initiate_connection: "mcp:settings",
	store_connection_api_key: "mcp:settings",
	install_tenant_mcp_app: "mcp:apps",
	install_tenant_mcp_apps: "mcp:apps",
	create_tenant_open_api_mcp_app: "mcp:apps",
	preview_tool_scopes: "mcp:apps",
	// Connection inventory is an apps:read API view of the caller's organization
	// or personal accounts. It never executes providers or returns credentials.
	get_connections_overview: "mcp:apps",
	list_mcp_authorizations: "mcp:apps",
	// The CLI resolves a saved workspace by listing only organizations the
	// authenticated principal belongs to. This is tenant account discovery,
	// not platform inventory, and must remain available to a scoped external
	// agent while it establishes its own gateway-bound session.
	list_all_mine: "mcp:settings",
	// Tenant owners bootstrap a least-privilege coding-harness identity by
	// issuing an org API key and binding it to an external-agent principal. Keep
	// the complete API-key lifecycle in the tenant-settings family: inventory and
	// expiry health are reads, while create/rotate/revoke/delete are security
	// administration. The API still enforces organization ownership and role
	// checks after this MCP capability gate.
	list_api_keys: "mcp:settings",
	get_expiring_keys: "mcp:settings",
	create_api_key: "mcp:settings",
	rotate_api_key: "mcp:settings",
	revoke_api_key: "mcp:settings",
	delete_api_key: "mcp:settings",
	// Removing an org-scoped tedi-to-app grant is ordinary worker capability
	// management. The API revalidates ownership of both records before revoking
	// FGA/AIH state; this generated procedure name does not begin with `tedi_`,
	// so it needs an exact family classification.
	delete_tedi_app_assignments: "mcp:tedis",
	get_workflow_status: "mcp:observe",
	list_workflow_definitions: "mcp:observe",
	list_workflow_definition_health: "mcp:observe",
	list_workflow_runs: "mcp:observe",
	// Read-only operational view over the docs-curation sweep ledger, schedule,
	// and execution receipts. The D1-synced tool is intentionally verb-first and
	// therefore needs an explicit observability classification.
	get_curation_console: "mcp:observe",
	// Governance one-pager (flywheel P5 #3) — an audit/analytics-family READ
	// (same scope family as audit_search): the decision-rights matrix is
	// static code facts, and the live state aggregates rows already readable
	// under mcp:memory/mcp:skills/mcp:messaging. platform:admin would defeat the
	// operator-legibility purpose by hiding governance from the governed.
	get_governance_overview: "mcp:observe",
	// Business capability map — org knowledge structure (flywheel P5 #2),
	// same scope family as objective_* / memory_* institutional-memory tools.
	create_capability: "mcp:memory",
	update_capability: "mcp:memory",
	archive_capability: "mcp:memory",
	list_capabilities: "mcp:memory",
	get_capability_tree: "mcp:memory",
	get_capability_coverage: "mcp:memory",
	list_unmapped_capability_entities: "mcp:memory",
	link_capability: "mcp:memory",
	unlink_capability: "mcp:memory",
	// Projects (areas or engagements grouping Work Items, plus rollup). Org work
	// structure, same institutional-memory family as the capability map and
	// objective_* tools — all eight map to mcp:memory (the granular access level
	// is then derived per-verb by toolToAccessLevel).
	create_project: "mcp:memory",
	update_project: "mcp:memory",
	archive_project: "mcp:memory",
	restore_project: "mcp:memory",
	list_projects: "mcp:memory",
	get_project: "mcp:memory",
	get_project_rollup: "mcp:memory",
	get_work_item_tree: "mcp:memory",
	get_work_item_rollup: "mcp:memory",
	// Work-graph steward (dup/stale/naming/orphan verifier + gated repair) —
	// same org-structure institutional-memory family; the read reports and the
	// run mutates, both under mcp:memory (per-verb access derived downstream).
	get_work_graph_health: "mcp:memory",
	run_work_graph_steward: "mcp:memory",
	// Org graph health (blocked-work dependency analysis — the org "digital
	// twin", Stage 1) — read-only multi-hop planner over the same org work/
	// capability structure, so it sits in the same institutional-memory family.
	get_org_graph_health: "mcp:memory",
	// Knowledge-market telemetry (flywheel P5 #6) — org institutional-memory
	// diagnostics, same scope family as the capability map and memory_* tools.
	get_knowledge_market_report: "mcp:memory",
	// Role templates (reusable role primitive) — create/list are template CRUD
	// and apply provisions persona/objectives/tags/profile onto a tedi, so all
	// three sit in the tedi-worker-management family (mcp:tedis), matching how
	// the tedi_* update tools are scoped. Per-verb access is derived downstream
	// (list=read, create=write, apply=write via ACCESS_LEVEL_OVERRIDES).
	create_role_template: "mcp:tedis",
	list_role_templates: "mcp:tedis",
	copy_platform_role_template: "mcp:tedis",
	update_role_template: "mcp:tedis",
	archive_role_template: "mcp:tedis",
	restore_role_template: "mcp:tedis",
	apply_role_template: "mcp:tedis",
};

export const OS_PREFIX_RULES: Array<{
	prefix: string;
	scope: McpCapabilityScopeName;
}> = [
	// Tedi worker management
	{ prefix: "tedi_", scope: "mcp:tedis" },
	{ prefix: "config_tedi_", scope: "mcp:tedis" },
	{ prefix: "device_", scope: "mcp:tedis" },
	{ prefix: "secret_", scope: "mcp:tedis" },
	// App / tool management
	{ prefix: "app_", scope: "mcp:apps" },
	{ prefix: "tool_", scope: "mcp:apps" },
	{ prefix: "adapter_", scope: "mcp:apps" },
	{ prefix: "domain_", scope: "mcp:apps" },
	{ prefix: "cron_", scope: "mcp:apps" },
	{ prefix: "assignment_", scope: "mcp:apps" },
	// Memory / knowledge
	{ prefix: "memory_", scope: "mcp:memory" },
	{ prefix: "objective_", scope: "mcp:memory" },
	{ prefix: "rationale_", scope: "mcp:memory" },
	{ prefix: "brain_", scope: "mcp:memory" },
	// Observability
	{ prefix: "gateway_", scope: "mcp:observe" },
	{ prefix: "audit_", scope: "mcp:observe" },
	{ prefix: "telemetry_", scope: "mcp:observe" },
	{ prefix: "storage_", scope: "mcp:observe" },
	{ prefix: "mcp_server_", scope: "mcp:observe" },
];

export const OS_ACCESS_LEVEL_OVERRIDES: Record<string, ToolAccessLevel> = {
	retire_rule: "write",
	restore_rule: "write",
	// Workspace revisions are ordinary author writes. Keep this exact: unknown
	// `revise_*` tools must still fail closed at the admin tier.
	revise_os_output: "write",
	revise_os_gadget: "write",
	propose_os_app_edit: "write",
	list_os_app_operations: "read",
	open_os_app: "read",
	invoke_os_app_operation: "write",
	move_os_conversation: "write",
	read_workspace_chat_turn: "read",
	read_agent_browser_chat: "read",
	send_agent_browser_message: "write",
	delete_agent_browser_chat: "write",
	accept_os_app_edit: "write",
	list_os_app_revisions: "read",
	restore_os_app_revision: "write",
	preview_os_app_draft: "write",
	revise_os_blueprint: "write",
	restore_os_blueprint: "write",
	run_tedi_turn: "write",
	open_computer: "write",
	close_computer: "write",
	read_execution: "read",
	cancel_execution: "write",
	exec: "write",
	read: "read",
	write: "write",
	edit: "write",
	delete: "write",
	ls: "read",
	find: "read",
	grep: "read",
	// "link"/"unlink" match neither the write nor read verb regexes and would
	// fall through to admin; they are ordinary org-scoped mapping writes.
	link_capability: "write",
	unlink_capability: "write",
	// "apply" matches neither the write nor read verb regexes; provisioning a
	// role onto a tedi is a mutating write (destructive-hint trips the approval
	// gate for interactive callers, but the access LEVEL is write, not admin).
	apply_role_template: "write",
	delete_tedi_app_assignments: "write",
	list_all_mine: "read",
	create_api_key: "admin",
};
