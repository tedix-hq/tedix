-- getProviderKeySpend stopped at its 9 s budget (20 Dec 2026): each read
-- scanned every call the organization made in the month. These indexes let
-- it start from the key's own executions and own-key gateway rows. Each
-- builds CONCURRENTLY so writes to these busy tables continue.
CREATE INDEX CONCURRENTLY "idx_provider_execution_org_external" ON "provider_execution_attempts" ("organization_id","provider") WHERE "settlement_mode" = 'external';--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_call_costs_org_own_key_calls" ON "tedi_call_costs" ("org_id","gateway_id","snapshot_at") WHERE "gateway_id" IN ('provider-key-attempt', 'provider-test', 'provider-voice', 'provider-key-skill', 'provider-document', 'aws-cloudwatch');
