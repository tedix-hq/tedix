CREATE INDEX CONCURRENTLY "idx_external_agent_attribution_org_principal_occurred" ON "external_agent_attributions" ("organization_id","principal_id","occurred_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_call_costs_org_tedi_snapshot" ON "tedi_call_costs" ("org_id","tedi_id","snapshot_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_attempt_outcome_org_kind_finished" ON "work_attempt_outcomes" ("org_id","work_kind","finished_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_events_item_type_occurred" ON "work_events" ("org_id","work_item_id","event_type","occurred_at");--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_events_held_digest_due" ON "work_events" (("payload" #>> '{proposalVerdict,digestAfter}'::text[]),"work_item_id") WHERE "event_type" = 'work.proposal_held';--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_interactions_digest_verdict_ids" ON "work_interactions" USING gin (("metadata" #> '{proposalVerdictIds}'::text[])) WHERE ("metadata" #> '{proposalVerdictIds}'::text[]) IS NOT NULL;
