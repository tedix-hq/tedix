import type {
	McpCapabilityScopeName,
	ToolAccessLevel,
} from "./mcp-capability-scopes";

/** Catalog, skills and content tools. */

export const CATALOG_EXACT_TOOL_RULES: Record<string, McpCapabilityScopeName> =
	{
		// Verb-first catalog operator tools miss the `catalog_` prefix rule. The API
		// keeps requireCatalogOperatorAccess on every catalog mutation; this gate
		// only names the capability family so the tools stop failing closed.
		list_catalog_apps: "mcp:catalog",
		get_catalog_app: "mcp:catalog",
		get_catalog_categories: "mcp:catalog",
		get_catalog_stats: "mcp:catalog",
		get_catalog_health_summary: "mcp:catalog",
		get_catalog_sync_logs: "mcp:catalog",
		get_recent_catalog_changes: "mcp:catalog",
		check_catalog_integrity: "mcp:catalog",
		trigger_catalog_sync: "mcp:catalog",
		trigger_catalog_scan: "mcp:catalog",
		run_catalog_test: "mcp:catalog",
		create_catalog_app: "mcp:catalog",
		update_catalog_app: "mcp:catalog",
		update_catalog_store_listing: "mcp:catalog",
		delete_catalog_app: "mcp:catalog",
		merge_catalog_apps: "mcp:catalog",
		reassign_catalog_plain_slug: "mcp:catalog",
		create_base_app_from_catalog: "mcp:catalog",
		// Verb-first skills-router tools miss the `skill_`/`skills_` prefix rules.
		// The API's skills guards stay authoritative after this capability gate.
		get_skills: "mcp:skills",
		improve_skills: "mcp:skills",
		move_skills: "mcp:skills",
		promote_skills: "mcp:skills",
		repair_skills: "mcp:skills",
		usage_skills: "mcp:skills",
		propose_workshop: "mcp:skills",
		inspect_workshop: "mcp:skills",
		revise_workshop: "mcp:skills",
		reject_workshop: "mcp:skills",
		apply_workshop: "mcp:skills",
		quarantine_workshop: "mcp:skills",
		list_sites: "mcp:content",
		list_managed_docs_sites: "mcp:content",
		list_docs_github_repositories: "mcp:content",
		build_docs_initial_publication: "mcp:content",
		create_cms_site: "mcp:content",
		begin_cms_domain: "mcp:content",
		get_cms_domain: "mcp:content",
		verify_cms_domain: "mcp:content",
		remove_cms_domain: "mcp:content",
		get_site_recovery_manifest: "mcp:content",
		start_cms_recovery_capture: "mcp:content",
		get_cms_recovery_capture: "mcp:content",
		purge_cms_recovery_capture: "mcp:content",
		start_cms_site_restore: "mcp:content",
		get_cms_site_restore: "mcp:content",
		set_site_lifecycle: "mcp:content",
		get_site_reconciliation: "mcp:content",
		run_site_reconciliation: "mcp:content",
		get_site_deprovision_plan: "mcp:content",
		get_site_deprovision_status: "mcp:content",
		deprovision_site: "mcp:content",
		repair_cms_media: "mcp:content",
		recover_deleted_cms_data: "mcp:content",
		read_cms_content_rows: "mcp:content",
		move_cms_site: "mcp:content",
		provision_theme_artifact_repo: "mcp:content",
		read_theme_artifact_head: "mcp:content",
		read_theme_artifact_file: "mcp:content",
		read_theme_artifact_log: "mcp:content",
		read_theme_artifact_diff: "mcp:content",
		checkout_theme_artifact_source: "mcp:content",
		commit_theme_artifact_files: "mcp:content",
		theme_artifact_commit_status: "mcp:content",
		theme_artifact_seed_status: "mcp:content",
		theme_artifact_seed_cancel: "mcp:content",
		move_prompts: "mcp:content",
		// AI-answer citation analytics (PromptWatch). A read-only marketing/AEO
		// visibility signal a CMO-class tedi must reach on its own. It is a proxied
		// connection tool with no D1 mcpConfig, so without an exact rule it falls to
		// the unclassified-tool failure — which no tedi holds — and silently locks the
		// worker out of its own analytics. mcp:observe (the analytics family, granted
		// to every tedi profile) is the correct floor; the API/connection remains
		// read-only, so there is no write exposure.
		get_grouped_citations: "mcp:observe",
		// Prompt taxonomy maintenance is a content operation. PromptWatch exposes
		// update_prompt through its official REST API (type + intent only), while
		// Peec uses the same verb for topic/tag assignment. Neither operation is
		// platform administration, so provider-backed imports must not fall through
		// to the platform:admin default before an aggregate namespace override is applied.
		update_prompt: "mcp:content",
		apply_skill_proposal: "mcp:skills",
		approve_skill_workflow: "mcp:skills",
		audit_low_quality_skills: "mcp:skills",
		audit_skill_tool_coverage: "mcp:skills",
		cancel_skill_workflow: "mcp:skills",
		check_work_item_watch: "mcp:skills",
		start_work_item_watch: "mcp:skills",
		compare_skill_workflow_revisions: "mcp:skills",
		delete_skills: "mcp:skills",
		find_skills: "mcp:skills",
		get_skill: "mcp:skills",
		get_skill_run_artifact: "mcp:skills",
		get_skill_workflow_reliability: "mcp:skills",
		list_skill_workflow_schedules: "mcp:skills",
		list_schedules: "mcp:apps",
		propose_skill_workflow_improvement: "mcp:skills",
		inspect_skill_workflow_improvement: "mcp:skills",
		activate_skill_workflow_improvement: "mcp:skills",
		get_skill_workflow_revision: "mcp:skills",
		get_skill_workflow_status: "mcp:skills",
		get_skill_portfolio_balance: "mcp:skills",
		get_skills_for_mcp: "mcp:skills",
		inspect_skill_proposal: "mcp:skills",
		inspect_skill_workflow_run: "mcp:skills",
		list_promotion_candidates: "mcp:skills",
		list_skill_run_artifacts: "mcp:skills",
		list_skill_workflow_history: "mcp:skills",
		list_skill_workflow_retry_candidates: "mcp:skills",
		list_skill_workflow_revisions: "mcp:skills",
		list_skill_workflow_steps: "mcp:skills",
		list_skill_workflow_tool_calls: "mcp:skills",
		list_skills: "mcp:skills",
		list_skills_by_app: "mcp:skills",
		list_skills_by_org: "mcp:skills",
		mine_skill_candidates: "mcp:skills",
		list_muscle_memories: "mcp:skills",
		register_muscle_memory: "mcp:skills",
		crystallize_muscle_memory: "mcp:skills",
		track_muscle_usage: "mcp:skills",
		preview_skill: "mcp:skills",
		preview_skills: "mcp:skills",
		promote_skill: "mcp:skills",
		propose_skill: "mcp:skills",
		pause_skill_workflow: "mcp:skills",
		archive_skill: "mcp:skills",
		archive_skills: "mcp:skills",
		restore_skill: "mcp:skills",
		remove_skill_schedule: "mcp:skills",
		pause_skill_schedule: "mcp:skills",
		quarantine_skill_proposal: "mcp:skills",
		read_skill: "mcp:skills",
		record_skill: "mcp:skills",
		record_skills: "mcp:skills",
		reject_skill_proposal: "mcp:skills",
		reject_skill_workflow: "mcp:skills",
		request_draft_promotion: "mcp:skills",
		request_skill_draft_promotion: "mcp:skills",
		repair_skill: "mcp:skills",
		revoke_skill_run: "mcp:skills",
		revise_skill_proposal: "mcp:skills",
		restart_skill_workflow: "mcp:skills",
		retire_unstarted_skill_workflow: "mcp:skills",
		resume_skill_workflow: "mcp:skills",
		resume_skill_schedule: "mcp:skills",
		run_skill_workflow: "mcp:skills",
		send_skill_workflow_event: "mcp:skills",
		track_skill_usage: "mcp:skills",
		update_skill_schedule: "mcp:skills",
		validate_skill: "mcp:skills",
		validate_skills: "mcp:skills",
	};

export const CATALOG_PREFIX_RULES: Array<{
	prefix: string;
	scope: McpCapabilityScopeName;
}> = [
	// Skills / procedural memory
	{ prefix: "skill_", scope: "mcp:skills" },
	{ prefix: "skills_", scope: "mcp:skills" },
	{ prefix: "muscle_memory_", scope: "mcp:skills" },
	// Content / blog
	{ prefix: "content_", scope: "mcp:content" },
	{ prefix: "blog_", scope: "mcp:content" },
	{ prefix: "ingest_", scope: "mcp:content" },
	{ prefix: "sync_", scope: "mcp:content" },
	// Catalog / marketplace
	{ prefix: "catalog_", scope: "mcp:catalog" },
	{ prefix: "marketplace_", scope: "mcp:catalog" },
	{ prefix: "submission_", scope: "mcp:catalog" },
];

export const CATALOG_ACCESS_LEVEL_OVERRIDES: Record<string, ToolAccessLevel> = {
	list_docs_github_repositories: "admin",
	build_docs_initial_publication: "admin",
	// Emdash marks editorial writes destructive to request action confirmation.
	// That hint does not make drafting or publishing content administration;
	// publication still passes the owned-channel authorization gate.
	content_create: "write",
	content_update: "write",
	content_publish: "write",
	// Repairing tenant media provisions provider infrastructure. Keep it above
	// ordinary editorial writes even though the operation is idempotent.
	repair_cms_media: "admin",
	recover_deleted_cms_data: "admin",
	read_cms_content_rows: "admin",
	move_cms_site: "admin",
	start_cms_recovery_capture: "admin",
	purge_cms_recovery_capture: "admin",
	start_cms_site_restore: "admin",
	create_cms_site: "admin",
	begin_cms_domain: "admin",
	verify_cms_domain: "admin",
	remove_cms_domain: "admin",
	apply_skill_proposal: "write",
	// Plural skills-router twins keep their singular counterparts' tiers.
	improve_skills: "write",
	move_skills: "write",
	usage_skills: "read",
	track_skill_usage: "read",
	propose_workshop: "write",
	revise_workshop: "write",
	reject_workshop: "write",
	apply_workshop: "write",
	quarantine_workshop: "admin",
	merge_catalog_apps: "admin",
	reassign_catalog_plain_slug: "admin",
	mine_skill_candidates: "write",
	activate_skill_workflow_improvement: "write",
	approve_skill_workflow: "write",
	cancel_skill_workflow: "write",
	pause_skill_workflow: "write",
	archive_skill: "write",
	archive_skills: "write",
	restore_skill: "write",
	remove_skill_schedule: "write",
	pause_skill_schedule: "write",
	resume_skill_schedule: "write",
	promote_skill: "admin",
	propose_skill: "write",
	propose_skill_workflow_improvement: "write",
	quarantine_skill_proposal: "admin",
	reject_skill_proposal: "write",
	reject_skill_workflow: "write",
	repair_skill: "write",
	revoke_skill_run: "admin",
	revise_skill_proposal: "write",
	restart_skill_workflow: "write",
	retire_unstarted_skill_workflow: "write",
	resume_skill_workflow: "write",
	run_skill_workflow: "write",
	send_skill_workflow_event: "write",
	register_muscle_memory: "write",
	crystallize_muscle_memory: "write",
	track_muscle_usage: "write",
	update_skill_schedule: "write",
};

/**
 * Aggregate-qualified exceptions checked before the namespace is stripped.
 *
 * `update_project` already names Tedix work-hierarchy maintenance and must stay
 * under mcp:memory. The private PromptWatch compatibility tools have different
 * business semantics, so only their fully qualified aggregate names are
 * content.
 */
export const EXACT_AGGREGATE_TOOL_RULES: Record<
	string,
	McpCapabilityScopeName
> = {
	promptwatch_project_tedix__move_prompts: "mcp:content",
	promptwatch_project_tedix__update_project: "mcp:content",
};

export const EXACT_AGGREGATE_ACCESS_LEVEL_OVERRIDES: Record<
	string,
	ToolAccessLevel
> = {
	// Moving PromptWatch prompt records between compatible monitors preserves
	// their identities and history. Keep the private migration primitive at
	// content.write; the generic unknown-verb fallback deliberately stays admin.
	promptwatch_project_tedix__move_prompts: "write",
};
