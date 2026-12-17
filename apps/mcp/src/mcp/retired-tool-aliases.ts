/**
 * Retired tool names that released clients still call. Each alias is a copy of
 * the current row under its old name: listings, tools/list and broad searches
 * omit it, while an exact-name search, describe or call still reaches it.
 * Calls keep the old name in execution records, so the 30-day call table shows
 * when an alias can be deleted from this map.
 */

import type { AppTool } from "./server-context";

const RETIRED_TOOL_ALIASES: Readonly<
	Record<string, { current: string; endpoint: string }>
> = {
	// Retired app-gating tool names.
	eligibility_app_gating: {
		current: "check_app_eligibility",
		endpoint: "appGating/eligibility",
	},
	installed_eligibility: {
		current: "check_installed_app_eligibility",
		endpoint: "appGating/installedEligibility",
	},
	runtime_tools: {
		current: "list_eligible_runtime_tools",
		endpoint: "appGating/runtimeTools",
	},
	// Retired apps tool names.
	is_apps_slug_available: {
		current: "check_app_slug_availability",
		endpoint: "apps/isSlugAvailable",
	},
	// Retired billing tool names.
	top_up_member: {
		current: "increase_member_credit_cap",
		endpoint: "billing/topUpMember",
	},
	// Retired connections tool names.
	adaptive_connect: {
		current: "get_adaptive_connection_url",
		endpoint: "connections/adaptiveConnect",
	},
	// Retired flywheel-health tool names.
	crons_flywheel_health: {
		current: "get_flywheel_cron_status",
		endpoint: "flywheelHealth/crons",
	},
	decision_episodes: {
		current: "list_flywheel_decision_episodes",
		endpoint: "flywheelHealth/decisionEpisodes",
	},
	fact_lifecycle: {
		current: "get_flywheel_fact_lifecycle",
		endpoint: "flywheelHealth/factLifecycle",
	},
	learning_curves: {
		current: "get_flywheel_learning_curves",
		endpoint: "flywheelHealth/learningCurves",
	},
	learning_validation: {
		current: "validate_flywheel_learning_replay",
		endpoint: "flywheelHealth/learningValidation",
	},
	producer_quality: {
		current: "get_flywheel_producer_quality",
		endpoint: "flywheelHealth/producerQuality",
	},
	pulse_flywheel_health: {
		current: "get_flywheel_pulse",
		endpoint: "flywheelHealth/pulse",
	},
	// Retired growth-snapshots tool names.
	latest_growth_snapshots: {
		current: "get_latest_growth_snapshot",
		endpoint: "growthSnapshots/latest",
	},
	// Retired listings tool names.
	adapters_listings: {
		current: "list_listing_adapters",
		endpoint: "listings/adapters",
	},
	markets_listings: {
		current: "list_supported_listing_markets",
		endpoint: "listings/markets",
	},
	// Retired organizations tool names.
	can_create_app: {
		current: "check_app_creation_eligibility",
		endpoint: "organizations/canCreateApp",
	},
	inventory_organizations_deletion: {
		current: "record_organization_deletion_inventory",
		endpoint: "organizations/inventoryDeletion",
	},
	is_organizations_slug_available: {
		current: "check_organization_slug_availability",
		endpoint: "organizations/isSlugAvailable",
	},
	// Retired os-app-runtime tool names.
	capability_os_app_runtime: {
		current: "invoke_app_resource_capability",
		endpoint: "osAppRuntime/capability",
	},
	client_os_app_runtime: {
		current: "read_app_browser_client",
		endpoint: "osAppRuntime/client",
	},
	client_error_status: {
		current: "get_app_client_error_status",
		endpoint: "osAppRuntime/clientErrorStatus",
	},
	// Retired os-collaborators tool names.
	access_os_collaborators: {
		current: "get_workspace_access",
		endpoint: "osCollaborators/access",
	},
	events_os_collaborators: {
		current: "wait_for_workspace_events",
		endpoint: "osCollaborators/events",
	},
	presence_os_collaborators: {
		current: "authorize_workspace_presence",
		endpoint: "osCollaborators/presence",
	},
	// Retired os-compute tool names.
	posture_os_compute: {
		current: "get_os_compute_posture",
		endpoint: "osCompute/posture",
	},
	// Retired os-shares tool names.
	reviews_create: {
		current: "create_os_review_batch",
		endpoint: "osShares/reviews/create",
	},
	reviews_get: {
		current: "get_os_review_batch",
		endpoint: "osShares/reviews/get",
	},
	reviews_get_for_gadget: {
		current: "get_os_app_review",
		endpoint: "osShares/reviews/getForGadget",
	},
	reviews_list_feedback: {
		current: "list_os_review_feedback",
		endpoint: "osShares/reviews/listFeedback",
	},
	reviews_save_feedback: {
		current: "save_os_review_feedback",
		endpoint: "osShares/reviews/saveFeedback",
	},
	reviews_save_gadget_feedback: {
		current: "save_os_app_review_feedback",
		endpoint: "osShares/reviews/saveGadgetFeedback",
	},
	shares_update: {
		current: "update_os_share_link",
		endpoint: "osShares/shares/update",
	},
	// Retired os-workspaces tool names.
	gadgets_get_code: {
		current: "get_os_gadget_code",
		endpoint: "osWorkspaces/gadgets/getCode",
	},
	blueprints_save_workspace: {
		current: "save_workspace_blueprint",
		endpoint: "osWorkspaces/blueprints/saveWorkspace",
	},
	collaboration_create_blueprint_app_update: {
		current: "create_blueprint_app_update",
		endpoint: "osWorkspaces/collaboration/createBlueprintAppUpdate",
	},
	collaboration_preview_blueprint_app_update: {
		current: "preview_blueprint_app_update",
		endpoint: "osWorkspaces/collaboration/previewBlueprintAppUpdate",
	},
	conversations_decline_move: {
		current: "decline_chat_move",
		endpoint: "osWorkspaces/conversations/declineMove",
	},
	conversations_delete_agent_browser_chat: {
		current: "delete_verified_agent_test_chat",
		endpoint: "osWorkspaces/conversations/deleteAgentBrowserChat",
	},
	conversations_move_targets: {
		current: "list_chat_move_targets",
		endpoint: "osWorkspaces/conversations/moveTargets",
	},
	conversations_read_agent_browser_chat: {
		current: "read_verified_agent_test_chat",
		endpoint: "osWorkspaces/conversations/readAgentBrowserChat",
	},
	conversations_read_chat_turn: {
		current: "read_workspace_chat_turn",
		endpoint: "osWorkspaces/conversations/readChatTurn",
	},
	conversations_redirect: {
		current: "get_workspace_chat_redirect",
		endpoint: "osWorkspaces/conversations/redirect",
	},
	conversations_send_agent_browser_message: {
		current: "send_verified_agent_test_message",
		endpoint: "osWorkspaces/conversations/sendAgentBrowserMessage",
	},
	executions_export: {
		current: "export_workspace_app_execution",
		endpoint: "osWorkspaces/executions/export",
	},
	gadgets_install_document: {
		current: "install_workspace_document_app",
		endpoint: "osWorkspaces/gadgets/installDocument",
	},
	gadgets_install_output_editor: {
		current: "install_workspace_output_editor",
		endpoint: "osWorkspaces/gadgets/installOutputEditor",
	},
	gadgets_search: {
		current: "search_workspace_apps",
		endpoint: "osWorkspaces/gadgets/search",
	},
	outputs_delete_folder: {
		current: "delete_workspace_output_folder",
		endpoint: "osWorkspaces/outputs/deleteFolder",
	},
	outputs_list_folders: {
		current: "list_workspace_output_folders",
		endpoint: "osWorkspaces/outputs/listFolders",
	},
	outputs_pin: {
		current: "pin_workspace_output",
		endpoint: "osWorkspaces/outputs/pin",
	},
	outputs_rename_folder: {
		current: "rename_workspace_output_folder",
		endpoint: "osWorkspaces/outputs/renameFolder",
	},
	outputs_set_folder: {
		current: "set_workspace_output_folder",
		endpoint: "osWorkspaces/outputs/setFolder",
	},
	resources_available_connections: {
		current: "list_workspace_connection_choices",
		endpoint: "osWorkspaces/resources/availableConnections",
	},
	resources_link_connections: {
		current: "link_workspace_connections",
		endpoint: "osWorkspaces/resources/linkConnections",
	},
	resources_rebind: {
		current: "rebind_workspace_connection",
		endpoint: "osWorkspaces/resources/rebind",
	},
	resources_start_repository_work: {
		current: "start_workspace_repository_work",
		endpoint: "osWorkspaces/resources/startRepositoryWork",
	},
	schedules_allow_personal_read: {
		current: "grant_schedule_personal_read",
		endpoint: "osWorkspaces/schedules/allowPersonalRead",
	},
	schedules_cancel_chat: {
		current: "cancel_workspace_chat_schedule",
		endpoint: "osWorkspaces/schedules/cancelChat",
	},
	schedules_cancel_tedi: {
		current: "cancel_tedi_schedule",
		endpoint: "osWorkspaces/schedules/cancelTedi",
	},
	schedules_create_tedi: {
		current: "create_tedi_schedule",
		endpoint: "osWorkspaces/schedules/createTedi",
	},
	schedules_run_now: {
		current: "run_workspace_skill_now",
		endpoint: "osWorkspaces/schedules/runNow",
	},
	schedules_set_personal_access: {
		current: "set_schedule_personal_access",
		endpoint: "osWorkspaces/schedules/setPersonalAccess",
	},
	schedules_update_tedi: {
		current: "update_tedi_schedule",
		endpoint: "osWorkspaces/schedules/updateTedi",
	},
	work_attach_project: {
		current: "attach_workspace_work_project",
		endpoint: "osWorkspaces/work/attachProject",
	},
	work_list_offer_projects: {
		current: "list_workspace_work_offer_projects",
		endpoint: "osWorkspaces/work/listOfferProjects",
	},
	work_list_projects: {
		current: "list_workspace_work_projects",
		endpoint: "osWorkspaces/work/listProjects",
	},
	work_remove_project: {
		current: "remove_workspace_work_project",
		endpoint: "osWorkspaces/work/removeProject",
	},
	workspace_preferences_list: {
		current: "list_os_workspace_preferences",
		endpoint: "osWorkspaces/workspacePreferences/list",
	},
	workspace_preferences_set_favorite: {
		current: "set_os_workspace_favorite",
		endpoint: "osWorkspaces/workspacePreferences/setFavorite",
	},
	workspace_preferences_touch: {
		current: "touch_os_workspace",
		endpoint: "osWorkspaces/workspacePreferences/touch",
	},
	workspaces_choose_personal: {
		current: "choose_personal_workspace",
		endpoint: "osWorkspaces/workspaces/choosePersonal",
	},
	workspaces_conversation_charges: {
		current: "get_workspace_conversation_charges",
		endpoint: "osWorkspaces/workspaces/conversationCharges",
	},
	workspaces_create_from_conversation: {
		current: "create_workspace_from_conversation",
		endpoint: "osWorkspaces/workspaces/createFromConversation",
	},
	workspaces_personal: {
		current: "get_or_create_personal_workspace",
		endpoint: "osWorkspaces/workspaces/personal",
	},
	// Retired personal-agent-inbound tool names.
	value_personal_agent_inbound: {
		current: "list_personal_agent_value",
		endpoint: "personalAgentInbound/value",
	},
	// Retired rationale-records tool names.
	chain_rationale_records: {
		current: "get_rationale_chain",
		endpoint: "rationaleRecords/chain",
	},
	// Retired routing-mode tool names.
	history_routing_mode: {
		current: "list_routing_history",
		endpoint: "routingMode/history",
	},
	// Retired secrets tool names.
	master_key_fingerprints: {
		current: "compare_master_key_fingerprints",
		endpoint: "secrets/masterKeyFingerprints",
	},
	// Retired skills tool names.
	usage_skills: { current: "track_skill_usage", endpoint: "skills/usage" },
	// Retired tedi-app-assignments tool names.
	mcp_access_health: {
		current: "get_tedi_mcp_access_health",
		endpoint: "tediAppAssignments/mcpAccessHealth",
	},
	// Retired tedis tool names.
	inventory_tedis_deletion: {
		current: "record_tedi_deletion_inventory",
		endpoint: "tedis/inventoryDeletion",
	},
	portable_git_read_access: {
		current: "issue_portable_git_read_access",
		endpoint: "tedis/portableGitReadAccess",
	},
	portable_import_begin: {
		current: "begin_portable_tedi_import",
		endpoint: "tedis/portableImportBegin",
	},
	portable_snapshot_page: {
		current: "get_portable_tedi_snapshot_page",
		endpoint: "tedis/portableSnapshotPage",
	},
	// Retired workspace-unread tool names.
	recent_chats: {
		current: "list_recent_workspace_chats",
		endpoint: "workspaceUnread/recentChats",
	},
	summary_workspace_unread: {
		current: "get_workspace_unread_summary",
		endpoint: "workspaceUnread/summary",
	},
	workspace_workspace_unread: {
		current: "get_workspace_unread_state",
		endpoint: "workspaceUnread/workspace",
	},
	// Memory graph names used by released clients and stored workflows.
	expertise_memory_graph: {
		current: "get_memory_expertise",
		endpoint: "memoryGraph/expertise",
	},
	feedback_memory_graph: {
		current: "record_memory_feedback",
		endpoint: "memoryGraph/feedback",
	},
	gaps_detect: {
		current: "detect_memory_gaps",
		endpoint: "memoryGraph/gaps/detect",
	},
	gaps_list: { current: "list_memory_gaps", endpoint: "memoryGraph/gaps/list" },
	gaps_report: {
		current: "get_memory_gap_report",
		endpoint: "memoryGraph/gaps/report",
	},
	gaps_resolve: {
		current: "resolve_memory_gap",
		endpoint: "memoryGraph/gaps/resolve",
	},
	graph_causal_chain: {
		current: "get_graph_causal_chain",
		endpoint: "memoryGraph/graph/causalChain",
	},
	graph_communities: {
		current: "list_graph_communities",
		endpoint: "memoryGraph/graph/communities",
	},
	graph_edges: {
		current: "list_graph_edges",
		endpoint: "memoryGraph/graph/edges",
	},
	graph_health: {
		current: "get_graph_database_health",
		endpoint: "memoryGraph/graph/health",
	},
	graph_influence: {
		current: "get_graph_influence",
		endpoint: "memoryGraph/graph/influence",
	},
	graph_maintenance: {
		current: "run_graph_maintenance",
		endpoint: "memoryGraph/graph/maintenance",
	},
	graph_maintenance_task_list: {
		current: "list_graph_gds_refresh_tasks",
		endpoint: "memoryGraph/graph/maintenanceTaskList",
	},
	graph_path: {
		current: "find_graph_path",
		endpoint: "memoryGraph/graph/path",
	},
	graph_similar: {
		current: "find_similar_graph_facts",
		endpoint: "memoryGraph/graph/similar",
	},
	graph_similar_decisions: {
		current: "find_similar_decisions",
		endpoint: "memoryGraph/graph/similarDecisions",
	},
	graph_sync: {
		current: "sync_memory_graph",
		endpoint: "memoryGraph/graph/sync",
	},
	graph_traverse: {
		current: "traverse_memory_graph",
		endpoint: "memoryGraph/graph/traverse",
	},
	graph_visualization: {
		current: "get_graph_visualization",
		endpoint: "memoryGraph/graph/visualization",
	},
	health_memory_graph: {
		current: "get_memory_health",
		endpoint: "memoryGraph/health",
	},
	health_findings: {
		current: "get_memory_health_findings",
		endpoint: "memoryGraph/healthFindings",
	},
	stats_memory_graph: {
		current: "get_memory_stats",
		endpoint: "memoryGraph/stats",
	},
	optimize_backlog: {
		current: "list_memory_optimization_backlog",
		endpoint: "memoryGraph/optimize/backlog",
	},
	optimize_execute: {
		current: "apply_memory_optimization",
		endpoint: "memoryGraph/optimize/execute",
	},
	optimize_scan: {
		current: "scan_memory_improvements",
		endpoint: "memoryGraph/optimize/scan",
	},
	// The Work board used these `_item_` names until it adopted the tedi
	// aggregate's names (Work 6181b0a0 for evidence, c23be947 for Attempts).
	submit_work_item_evidence: {
		current: "submit_work_evidence",
		endpoint: "workItems/submitEvidence",
	},
	list_work_item_evidence: {
		current: "list_work_evidence",
		endpoint: "workItems/listEvidence",
	},
	start_work_item_attempt: {
		current: "start_work_attempt",
		endpoint: "workItems/startAttempt",
	},
	heartbeat_work_item_attempt: {
		current: "heartbeat_work_attempt",
		endpoint: "workItems/heartbeatAttempt",
	},
	settle_work_item_attempt: {
		current: "settle_work_attempt",
		endpoint: "workItems/settleAttempt",
	},
	// The Work board kept the generated plural name after the CLI moved to
	// wait_work_item (Work 56c5606c); older CLIs and lane prompts call it.
	wait_work_items: {
		current: "wait_work_item",
		endpoint: "workItems/wait",
	},
	// The Work board kept the generated name after dispatchers moved to
	// list_work_queue_readiness (Work e67d345a).
	list_readiness_projection: {
		current: "list_work_queue_readiness",
		endpoint: "workItems/listReadinessProjection",
	},
	// Stored skill workflows call the work app's pre-851d492a1d comment name
	// (github-workflow-runs-report failed on it, Work 3e95d5e9).
	add_comment: {
		current: "add_work_item_comment",
		endpoint: "workItems/addComment",
	},
};

const RETIRED_ALIAS_OF = "_retiredAliasOf";
const ALIASES_BY_ENDPOINT = Map.groupBy(
	Object.entries(RETIRED_TOOL_ALIASES),
	([, { endpoint }]) => endpoint,
);

/** The current tool id a hidden alias row stands for. */
export function retiredAliasOf(tool: {
	config?: Record<string, unknown> | null;
}): string | undefined {
	const current = tool.config?.[RETIRED_ALIAS_OF];
	return typeof current === "string" ? current : undefined;
}

/**
 * Append a hidden alias for each current row a retired name maps to. Tedi
 * aggregate rows never carried the old names, and a registry that still holds
 * the old row (before the API sync renames it) gets no alias.
 */
export function withRetiredToolAliases(tools: AppTool[]): AppTool[] {
	const ids = new Set(tools.map((tool) => tool.toolId));
	const aliases: AppTool[] = [];
	for (const tool of tools) {
		if (tool.config?._aggregateTediSlug !== undefined) continue;
		const endpoint = tool.config?.endpoint;
		if (typeof endpoint !== "string") continue;
		for (const [retired, { current }] of ALIASES_BY_ENDPOINT.get(endpoint) ??
			[]) {
			if (!tool.toolId.endsWith(current)) continue;
			const prefix = tool.toolId.slice(0, -current.length);
			if (prefix && !prefix.endsWith("__")) continue;
			const toolId = `${prefix}${retired}`;
			if (ids.has(toolId)) continue;
			ids.add(toolId);
			aliases.push({
				...tool,
				toolId,
				title: tool.title === tool.toolId ? toolId : tool.title,
				config: { ...tool.config, [RETIRED_ALIAS_OF]: tool.toolId },
			});
		}
	}
	return aliases.length > 0 ? [...tools, ...aliases] : tools;
}
