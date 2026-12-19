export type SiteBuilderTool = {
	inputSchema?: unknown;
	name: string;
	outputSchema?: unknown;
};

export const EXPECTED_THEME_CONTROL_TOOLS = [
	"provision_theme_artifact_repo",
	"read_theme_artifact_head",
	"read_theme_artifact_file",
	"read_theme_artifact_log",
	"read_theme_artifact_diff",
	"checkout_theme_artifact_source",
	"commit_theme_artifact_files",
	"theme_artifact_commit_status",
	"theme_artifact_seed_status",
	"theme_artifact_seed_cancel",
	"theme_list_files",
	"theme_read_file",
	"theme_write_file",
	"theme_write_files",
	"theme_diff_template",
	"theme_starter_diff",
	"theme_starter_apply",
	"theme_fleet_status",
	"theme_resync_template",
	"theme_preview_start",
	"theme_preview_status",
	"theme_preview_stop",
	"theme_preview_exec",
	"theme_preview_exec_status",
	"theme_preview_exec_cancel",
	"theme_build",
	"theme_build_status",
	"theme_build_cancel",
	"theme_deploy",
	"theme_deploy_status",
	"theme_publish_receipt",
	"theme_verify_public_routes",
	"theme_workspace_status",
	"theme_list_versions",
	"theme_rollback",
] as const;

export const EXPECTED_PREVIEW_LIFECYCLE_TOOLS = [
	"theme_preview_start",
	"theme_preview_status",
	"theme_preview_stop",
] as const;

export const EXPECTED_CONTENT_OPERATOR_TOOLS = [
	"get_site_overview",
	"content_list",
	"list_content_byline_entries",
	"list_content_authors",
	"content_schedule",
	"content_unschedule",
] as const;

export function missingExpected(
	expected: readonly string[],
	names: Iterable<string>,
): string[] {
	const present = new Set(names);
	return expected.filter((tool) => !present.has(tool));
}
