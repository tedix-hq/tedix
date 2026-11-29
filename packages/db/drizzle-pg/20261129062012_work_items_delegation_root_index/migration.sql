DROP INDEX "idx_memory_domains_org";--> statement-breakpoint
DROP INDEX "idx_memory_edges_source";--> statement-breakpoint
DROP INDEX "idx_tedi_expertise_tedi";--> statement-breakpoint
DROP INDEX "idx_provider_execution_authorized";--> statement-breakpoint
CREATE INDEX "idx_provider_execution_authorized" ON "provider_execution_attempts" ("authorized_at","billing_reservation_id");--> statement-breakpoint
CREATE INDEX "idx_billing_charge_created" ON "billing_usage_charges" ("created_at");--> statement-breakpoint
-- "os_workspace_resources_org_provider_object_status_idx" is intentionally
-- absent: 20261128181500_lane7-workspace-triggers-and-indexes already creates
-- it out of band, before the schema snapshot recorded it.
-- "idx_work_items_delegation_root" moved to
-- 20261129113000_work_items_delegation_root_index so the approved index rolls
-- out through the guarded additive route; the remaining statements here stay
-- deferred for separate owner review.
CREATE INDEX "idx_call_costs_reservation_health" ON "tedi_call_costs" ("billing_reservation_id","success","org_id","gateway_log_id","snapshot_at");--> statement-breakpoint
CREATE INDEX "idx_work_interactions_org_status_created" ON "work_interactions" ("org_id","status","created_at","id");