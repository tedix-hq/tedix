export const GADGET_TOOLS = [
	{
		toolId: "list_os_gadgets",
		endpoint: "osWorkspaces/gadgets/list",
		kind: "read",
	},
	{
		toolId: "create_os_gadget",
		endpoint: "osWorkspaces/gadgets/create",
		kind: "write",
	},
	{
		toolId: "get_os_gadget",
		endpoint: "osWorkspaces/gadgets/get",
		kind: "read",
	},
	{
		toolId: "revise_os_gadget",
		endpoint: "osWorkspaces/gadgets/revise",
		kind: "write",
	},
	{
		toolId: "propose_os_app_edit",
		endpoint: "osAppRuntime/proposeEdit",
		kind: "write",
	},
	{
		toolId: "list_os_app_operations",
		endpoint: "osAppRuntime/listOperations",
		kind: "read",
	},
	{
		toolId: "open_os_app",
		endpoint: "osAppRuntime/open",
		kind: "read",
	},
	{
		toolId: "invoke_os_app_operation",
		endpoint: "osAppRuntime/invokeOperation",
		kind: "destructive",
	},
	{
		toolId: "accept_os_app_edit",
		endpoint: "osAppRuntime/acceptEdit",
		kind: "write",
	},
	{
		toolId: "list_os_app_revisions",
		endpoint: "osAppRuntime/revisions",
		kind: "read",
	},
	{
		toolId: "restore_os_app_revision",
		endpoint: "osAppRuntime/restoreRevision",
		kind: "write",
	},
	{
		toolId: "preview_os_app_draft",
		endpoint: "osAppRuntime/draft",
		kind: "write",
	},
	{
		toolId: "archive_os_gadget",
		endpoint: "osWorkspaces/gadgets/archive",
		kind: "write",
	},
	{
		toolId: "rename_os_gadget",
		endpoint: "osWorkspaces/gadgets/rename",
		kind: "write",
	},
	{
		toolId: "restore_os_gadget",
		endpoint: "osWorkspaces/gadgets/restore",
		kind: "write",
	},
	{
		toolId: "run_os_gadget",
		endpoint: "osWorkspaces/gadgets/run",
		kind: "destructive",
	},
	{
		toolId: "delete_os_gadget",
		endpoint: "osWorkspaces/gadgets/delete",
		kind: "destructive",
	},
] as const;
