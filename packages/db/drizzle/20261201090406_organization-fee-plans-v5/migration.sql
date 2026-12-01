-- Organization-fee plans (Stripe catalog v5), approved 22 Nov 2026: each plan
-- has a monthly organization fee (monthly_price_micros, annual = 10 months),
-- a builder seat price and an active-agent price in metadata.pricing.
-- Approvers and viewers are free. AI is charged on top in credits, so no
-- credits are included. Each row takes the next free version of its plan key.
-- Existing accounts keep the plan version they reference, and existing Stripe
-- subscriptions keep the version of their own catalog (v4).
INSERT INTO billing_plan_versions (
	id, plan_key, version, status, name, currency,
	monthly_price_micros, annual_price_micros, included_monthly_credits,
	credit_fx, max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
	allow_overage, metadata, effective_at
)
SELECT
	plan.id, plan.plan_key,
	COALESCE((
		SELECT MAX(existing.version)
		FROM billing_plan_versions AS existing
		WHERE existing.plan_key = plan.plan_key
	), 0) + 1,
	'active', plan.name, 'eur',
	plan.monthly_price_micros, plan.monthly_price_micros * 10, 0,
	'{"microUsdPerEur":1118100,"source":"https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml","asOf":"2026-10-12"}',
	plan.max_tedis, plan.max_cron_jobs_per_tedi, plan.max_iterations_per_task,
	1, plan.metadata, '2026-12-01T00:00:00.000Z'
FROM (
	SELECT
		'solo-eur-v5' AS id, 'solo' AS plan_key, 'Solo' AS name,
		0 AS monthly_price_micros,
		3 AS max_tedis, 10 AS max_cron_jobs_per_tedi,
		16 AS max_iterations_per_task,
		'{"stripeCatalogVersion":5,"pricing":{"perOrganizationMicros":null,"builderSeatMicros":0,"includedBuilderSeats":1,"maxBuilderSeats":1,"activeAgentMicros":15000000,"activeAgentVolume":null,"maxActiveAgents":3,"freeRoles":["approver","viewer"]}}' AS metadata
	UNION ALL
	SELECT
		'startup-eur-v5', 'startup', 'Startup', 49000000, 25, 25, 32,
		'{"stripeCatalogVersion":5,"pricing":{"perOrganizationMicros":null,"builderSeatMicros":10000000,"includedBuilderSeats":0,"maxBuilderSeats":null,"activeAgentMicros":15000000,"activeAgentVolume":null,"maxActiveAgents":null,"freeRoles":["approver","viewer"]}}'
	UNION ALL
	SELECT
		'agency-eur-v5', 'agency', 'Agency', 199000000, 100, 50, 64,
		'{"stripeCatalogVersion":5,"pricing":{"perOrganizationMicros":null,"builderSeatMicros":10000000,"includedBuilderSeats":0,"maxBuilderSeats":null,"activeAgentMicros":15000000,"activeAgentVolume":null,"maxActiveAgents":null,"freeRoles":["approver","viewer"]}}'
	UNION ALL
	SELECT
		'enterprise-eur-v5', 'enterprise', 'Enterprise', 1000000000, 250, 50, 64,
		'{"stripeCatalogVersion":5,"pricing":{"perOrganizationMicros":null,"builderSeatMicros":10000000,"includedBuilderSeats":0,"maxBuilderSeats":null,"activeAgentMicros":15000000,"activeAgentVolume":{"aboveAgents":100,"micros":12000000},"maxActiveAgents":null,"freeRoles":["approver","viewer"]}}'
	UNION ALL
	SELECT
		'group-eur-v5', 'group', 'Group', 5000000000, 1000, 50, 64,
		'{"stripeCatalogVersion":5,"pricing":{"perOrganizationMicros":500000000,"builderSeatMicros":8000000,"includedBuilderSeats":0,"maxBuilderSeats":null,"activeAgentMicros":12000000,"activeAgentVolume":null,"maxActiveAgents":null,"freeRoles":["approver","viewer"]}}'
) AS plan
WHERE NOT EXISTS (
	SELECT 1 FROM billing_plan_versions AS existing WHERE existing.id = plan.id
);
