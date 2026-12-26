-- The Usage report totals its Bedrock calls. Without this index that read goes
-- through every call of the organization in the period, was cut off at its 6 s
-- budget in a third of the reports (26 Dec 2026), and held up the page until
-- then. Builds CONCURRENTLY so writes to this busy table continue.
CREATE INDEX CONCURRENTLY "idx_call_costs_org_bedrock" ON "tedi_call_costs" ("org_id","snapshot_at") WHERE "provider" = 'aws-bedrock';
