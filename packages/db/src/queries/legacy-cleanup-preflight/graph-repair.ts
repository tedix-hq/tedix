import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

/**
 * Work 0776942c: whether each organization's memory graph has had its baseline
 * repair, how many updates still wait, and its GDS refresh runs. The part of a
 * reason after ":" can name an id or a count, so only its code is returned.
 */
export function graphRepairChecks(): PreflightCheck[] {
	return [
		{
			check: "organizations by baseline repair",
			statement: sql`SELECT count(*)::int AS organizations,
				count(g.organization_id)::int AS "withReadinessRow",
				count(*) FILTER (WHERE g.repair_phase = 'complete')::int AS "repairComplete",
				count(*) FILTER (WHERE g.repair_phase IS NOT NULL AND g.repair_phase <> 'complete')::int AS "repairUnfinished",
				count(*) FILTER (WHERE g.repair_phase IS NULL)::int AS "neverRepaired",
				count(*) FILTER (WHERE g.repair_phase IS NULL AND coalesce(f.total, 0) > 0)::int AS "neverRepairedWithFacts",
				count(*) FILTER (WHERE g.state = 'ready')::int AS ready
				FROM organizations AS o
				LEFT JOIN graph_projection_readiness AS g ON g.organization_id = o.id
				LEFT JOIN memory_fact_org_counts AS f ON f.organization_id = o.id`,
		},
		{
			check: "graph_projection_readiness",
			statement: sql`SELECT o.id AS "organizationId",
				coalesce(f.total, 0) AS facts,
				g.state,
				split_part(g.reason, ':', 1) AS reason,
				g.repair_phase AS "repairPhase",
				g.repair_started_at AS "repairStartedAt",
				g.last_certified_at AS "lastCertifiedAt",
				g.gds_watermark AS "gdsWatermark",
				(SELECT count(*)::int FROM graph_projection_outbox AS e
					WHERE e.organization_id = o.id
						AND e.sequence > coalesce(c.last_projected_sequence, 0)) AS pending
				FROM organizations AS o
				LEFT JOIN graph_projection_readiness AS g ON g.organization_id = o.id
				LEFT JOIN graph_projection_consumers AS c ON c.organization_id = o.id
				LEFT JOIN memory_fact_org_counts AS f ON f.organization_id = o.id
				WHERE g.organization_id IS NOT NULL OR coalesce(f.total, 0) > 0
				ORDER BY 2 DESC, 1`,
		},
		{
			check: "graph_projection_maintenance_runs",
			statement: sql`SELECT organization_id AS "organizationId", operation, status,
				count(*)::int AS runs, max(completed_at) AS "lastCompletedAt"
				FROM graph_projection_maintenance_runs
				GROUP BY organization_id, operation, status ORDER BY 4 DESC`,
		},
	];
}
