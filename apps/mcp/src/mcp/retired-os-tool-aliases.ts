export const RETIRED_OS_TOOL_ALIASES = {
	// App runtime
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
	// Collaborators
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
	// Compute
	posture_os_compute: {
		current: "get_os_compute_posture",
		endpoint: "osCompute/posture",
	},
	// Shares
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
	// Workspaces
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
	// Workspace unread state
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
} as const;
