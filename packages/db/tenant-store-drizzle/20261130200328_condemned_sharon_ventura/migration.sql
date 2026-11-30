DROP INDEX IF EXISTS `idx_kernel_conversations_org_conversation`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_conversations_org_last_message`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_conversations_org_workspace_last_message`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_events_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_events_org_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_events_conversation_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_events_conversation_run_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_events_run_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_events_delegated_tedi`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_runs_conversation_updated`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_runs_status_updated`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_runs_child`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_runs_org_child`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_runs_org_output_revision`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_runtime_runs_org_updated`;--> statement-breakpoint
DROP INDEX IF EXISTS `uniq_kernel_tool_results_object_key`;--> statement-breakpoint
DROP INDEX IF EXISTS `uniq_kernel_tool_results_source`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_tool_results_conversation_active`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_tool_results_cleanup`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_kernel_tool_results_digest`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_tedi_artifacts_org`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_tedi_artifacts_tedi_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_tedi_artifacts_conversation`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_tedi_artifacts_run`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_tedi_artifacts_kind`;--> statement-breakpoint
DROP TABLE `kernel_conversations`;--> statement-breakpoint
DROP TABLE `kernel_runtime_events`;--> statement-breakpoint
DROP TABLE `kernel_runtime_runs`;--> statement-breakpoint
DROP TABLE `kernel_tool_results`;--> statement-breakpoint
DROP TABLE `tedi_artifacts`;