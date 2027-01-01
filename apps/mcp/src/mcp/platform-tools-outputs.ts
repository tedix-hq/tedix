export const EXECUTION_TOOLS = [
	{
		toolId: "list_os_gadget_executions",
		endpoint: "osWorkspaces/executions/list",
		kind: "read",
	},
	{
		toolId: "copy_os_gadget_execution_output",
		endpoint: "osWorkspaces/executions/copyOutput",
		kind: "write",
	},
	{
		toolId: "archive_detached_os_gadget_execution_outputs",
		endpoint: "osWorkspaces/executions/archiveDetachedOutputs",
		kind: "write",
	},
	{
		toolId: "get_os_gadget_execution",
		endpoint: "osWorkspaces/executions/get",
		kind: "read",
	},
] as const;

export const OUTPUT_TOOLS = [
	{
		toolId: "list_os_outputs",
		endpoint: "osWorkspaces/outputs/list",
		kind: "read",
	},
	{
		toolId: "preview_editable_file_copies",
		endpoint: "osWorkspaces/outputs/previewEditableCopies",
		kind: "read",
	},
	{
		toolId: "make_editable_file_copies",
		endpoint: "osWorkspaces/outputs/makeEditableCopies",
		kind: "write",
	},
	{
		toolId: "undo_editable_file_copies",
		endpoint: "osWorkspaces/outputs/undoEditableCopies",
		kind: "write",
	},
	{
		toolId: "create_os_output",
		endpoint: "osWorkspaces/outputs/create",
		kind: "write",
	},
	{
		toolId: "get_os_output",
		endpoint: "osWorkspaces/outputs/get",
		kind: "read",
	},
	{
		toolId: "preview_sheet_year_copy",
		endpoint: "osWorkspaces/outputs/previewSheetYearCopy",
		kind: "read",
	},
	{
		toolId: "duplicate_os_output",
		endpoint: "osWorkspaces/outputs/duplicate",
		kind: "write",
	},
	{
		toolId: "revise_os_output",
		endpoint: "osWorkspaces/outputs/revise",
		kind: "write",
	},
	{
		toolId: "list_os_output_comments",
		endpoint: "osWorkspaces/outputs/listComments",
		kind: "read",
	},
	{
		toolId: "add_os_output_comment",
		endpoint: "osWorkspaces/outputs/addComment",
		kind: "write",
	},
	{
		toolId: "resolve_os_output_comment",
		endpoint: "osWorkspaces/outputs/resolveComment",
		kind: "write",
	},
	{
		toolId: "patch_os_document",
		endpoint: "osWorkspaces/outputs/patchDocument",
		kind: "write",
	},
	{
		toolId: "patch_os_slides",
		endpoint: "osWorkspaces/outputs/patchSlides",
		kind: "write",
	},
	{
		toolId: "set_os_sheet_range",
		endpoint: "osWorkspaces/outputs/setSheetRange",
		kind: "write",
	},
	{
		toolId: "export_os_output",
		endpoint: "osWorkspaces/outputs/export",
		kind: "write",
	},
	{
		toolId: "archive_os_output",
		endpoint: "osWorkspaces/outputs/archive",
		kind: "write",
	},
	{
		toolId: "preview_archived_folder",
		endpoint: "osWorkspaces/outputs/previewArchivedFolder",
		kind: "read",
	},
	{
		toolId: "restore_os_output",
		endpoint: "osWorkspaces/outputs/restore",
		kind: "write",
	},
] as const;
