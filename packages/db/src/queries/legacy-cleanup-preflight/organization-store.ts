import { sql } from "drizzle-orm";
import { ACTIVE_ATTEMPT_STATES } from "../work-items/factory-state";
import type { PreflightCheck } from "./types";

/**
 * Work 46aea6d5: what each organization keeps in the core store for the
 * tables an organization's own Work store also covers.
 */
export function organizationStoreChecks(): PreflightCheck[] {
	const active = sql.join(
		ACTIVE_ATTEMPT_STATES.map((state) => sql`${state}`),
		sql`, `,
	);
	return [
		{
			check: "work_items",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows
				FROM work_items GROUP BY org_id ORDER BY 2 DESC`,
		},
		{
			check: "work_attempts",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows,
				count(*) FILTER (WHERE runtime_state IN (${active}))::int AS active
				FROM work_attempts GROUP BY org_id ORDER BY 2 DESC`,
		},
		{
			check: "work_interactions",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows,
				count(*) FILTER (WHERE kind = 'coordination' AND target_type = 'user')::int AS coordination,
				count(*) FILTER (WHERE status = 'open')::int AS open
				FROM work_interactions GROUP BY org_id ORDER BY 2 DESC`,
		},
		{
			check: "work_interaction_responses",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows
				FROM work_interaction_responses GROUP BY org_id ORDER BY 2 DESC`,
		},
		{
			check: "work_interaction_deliveries",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows
				FROM work_interaction_deliveries GROUP BY org_id ORDER BY 2 DESC`,
		},
		{
			check: "work_approval_decisions",
			statement: sql`SELECT p.org_id AS "organizationId", count(*)::int AS rows
				FROM work_approval_decisions AS d
				JOIN work_approval_proposals AS p ON p.id = d.proposal_id
				GROUP BY p.org_id ORDER BY 2 DESC`,
		},
		{
			check: "external_agent_sessions",
			statement: sql`SELECT organization_id AS "organizationId", count(*)::int AS rows,
				count(*) FILTER (WHERE ended_at IS NULL)::int AS open
				FROM external_agent_sessions GROUP BY organization_id ORDER BY 2 DESC`,
		},
		{
			check: "machine_tool_calls",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows,
				count(*) FILTER (WHERE status IN ('pending', 'claimed'))::int AS open
				FROM machine_tool_calls GROUP BY org_id ORDER BY 2 DESC`,
		},
		{
			// A lease with a payload revision keeps its details only in the
			// organization's own store.
			check: "workstation_leases",
			statement: sql`SELECT org_id AS "organizationId", count(*)::int AS rows,
				count(*) FILTER (WHERE payload_revision IS NOT NULL)::int AS "detailsInOwnStore"
				FROM workstation_leases GROUP BY org_id ORDER BY 2 DESC`,
		},
	];
}
