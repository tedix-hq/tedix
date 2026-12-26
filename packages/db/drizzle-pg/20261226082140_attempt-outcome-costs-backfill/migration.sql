-- Fill in the runs settled before the trigger of the previous migration. The
-- trigger already keeps new ones and later corrections, so this needs no table
-- lock; it touches none of the columns that fire the outcome triggers.
UPDATE work_attempt_outcomes AS o
SET (reported_cost_micros, observed_cost_micros, expected_cost_usd, cost_basis, provider_key) = (
 SELECT cost.reported_cost_micros, cost.observed_cost_micros, cost.expected_cost_usd, cost.cost_basis, cost.provider_key
 FROM work_attempt_outcome_costs(o.metadata, o.outcome, o.tool, o.cost_micros, o.estimated_cost_usd, o.tokens_in) AS cost
);
