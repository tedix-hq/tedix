export const WORKSPACE_TOOLS = [
	// Tedix OS workspace domain (osWorkspaces, D1-canonical). The OS domain
	// owns the `os` namespace outright.
	{
		toolId: "move_os_conversation",
		endpoint: "osWorkspaces/conversations/move",
		kind: "write",
	},
	{
		toolId: "list_os_workspaces",
		endpoint: "osWorkspaces/workspaces/list",
		kind: "read",
	},
	{
		toolId: "create_os_workspace",
		endpoint: "osWorkspaces/workspaces/create",
		kind: "write",
	},
	{
		toolId: "get_os_workspace",
		endpoint: "osWorkspaces/workspaces/get",
		kind: "read",
	},
	{
		toolId: "update_os_workspace",
		endpoint: "osWorkspaces/workspaces/update",
		kind: "write",
	},
	{
		toolId: "archive_os_workspace",
		endpoint: "osWorkspaces/workspaces/archive",
		kind: "write",
	},
	{
		toolId: "rehearse_workspace_storage_recovery",
		endpoint: "osWorkspaces/workspaces/rehearseStorageRecovery",
		kind: "write",
	},
	{
		toolId: "restore_os_workspace",
		endpoint: "osWorkspaces/workspaces/restore",
		kind: "write",
	},
	{
		toolId: "set_os_workspace_icon",
		endpoint: "osWorkspaces/workspaces/setIcon",
		kind: "write",
	},
	{
		toolId: "remove_os_workspace_icon",
		endpoint: "osWorkspaces/workspaces/removeIcon",
		kind: "write",
	},
	{
		toolId: "list_os_workspace_preferences",
		endpoint: "osWorkspaces/workspacePreferences/list",
		kind: "read",
	},
	{
		toolId: "set_os_workspace_favorite",
		endpoint: "osWorkspaces/workspacePreferences/setFavorite",
		kind: "write",
	},
	{
		toolId: "touch_os_workspace",
		endpoint: "osWorkspaces/workspacePreferences/touch",
		kind: "write",
	},
	{
		toolId: "request_os_workspace_file_upload",
		endpoint: "osWorkspaces/resources/requestFileUpload",
		kind: "write",
	},
	{
		toolId: "confirm_os_workspace_file_upload",
		endpoint: "osWorkspaces/resources/confirmFileUpload",
		kind: "write",
	},
	{
		toolId: "get_os_workspace_file",
		endpoint: "osWorkspaces/resources/getFile",
		kind: "read",
	},
	{
		toolId: "list_os_workspace_resources",
		endpoint: "osWorkspaces/resources/list",
		kind: "read",
	},
	{
		toolId: "create_os_workspace_resource",
		endpoint: "osWorkspaces/resources/create",
		kind: "write",
	},
	{
		toolId: "get_os_workspace_resource",
		endpoint: "osWorkspaces/resources/get",
		kind: "read",
	},
	{
		toolId: "list_os_workspace_drive_files",
		endpoint: "osWorkspaces/resources/listDriveFiles",
		kind: "read",
	},
	{
		toolId: "read_os_workspace_drive_file",
		endpoint: "osWorkspaces/resources/readDriveFile",
		kind: "read",
	},
	{
		toolId: "read_os_workspace_pdf",
		endpoint: "osWorkspaces/resources/readPdf",
		kind: "read",
	},
	{
		toolId: "rename_os_workspace_resource",
		endpoint: "osWorkspaces/resources/rename",
		kind: "write",
	},
	{
		toolId: "remove_os_workspace_resource",
		endpoint: "osWorkspaces/resources/remove",
		kind: "write",
	},
	{
		toolId: "list_os_workspace_schedules",
		endpoint: "osWorkspaces/schedules/list",
		kind: "read",
	},
	{
		toolId: "link_os_workspace_skill",
		endpoint: "osWorkspaces/schedules/link",
		kind: "write",
	},
	{
		toolId: "unlink_os_workspace_skill",
		endpoint: "osWorkspaces/schedules/unlink",
		kind: "write",
	},
	{
		toolId: "link_os_workspace_factory_skills",
		endpoint: "osWorkspaces/schedules/linkFactorySkills",
		kind: "write",
	},
] as const;

export const BLUEPRINT_TOOLS = [
	{
		toolId: "list_os_blueprints",
		endpoint: "osWorkspaces/blueprints/list",
		kind: "read",
	},
	{
		toolId: "save_workspace_as_blueprint",
		endpoint: "osWorkspaces/blueprints/saveWorkspace",
		kind: "write",
	},
	{
		toolId: "create_os_blueprint",
		endpoint: "osWorkspaces/blueprints/create",
		kind: "write",
	},
	{
		toolId: "get_os_blueprint",
		endpoint: "osWorkspaces/blueprints/get",
		kind: "read",
	},
	{
		toolId: "revise_os_blueprint",
		endpoint: "osWorkspaces/blueprints/revise",
		kind: "write",
	},
	{
		toolId: "publish_os_blueprint",
		endpoint: "osWorkspaces/blueprints/publish",
		kind: "write",
	},
	{
		toolId: "instantiate_os_blueprint",
		endpoint: "osWorkspaces/blueprints/instantiate",
		kind: "write",
	},
] as const;
