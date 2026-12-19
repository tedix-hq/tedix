import type { DbClient } from "../../client";
import {
	type OrgGraphBlockerCounts,
	type OrgGraphBlockerTedi,
	type OrgGraphRootBlocker,
	getOrgGraphBlockers,
} from "./blockers";
import {
	type OrgGraphCapabilityStall,
	computeCapabilityStall,
} from "./capability-stall";

const ORG_GRAPH_DEFAULT_LIMIT = 20;
const ORG_GRAPH_MAX_LIMIT = 100;

export interface OrgGraphHealthReport {
	orgId: string;
	generatedAt: string;
	limit: number;
	/** Top `limit` root blockers, downstreamBlockedCount desc → id asc. */
	rootBlockers: OrgGraphRootBlocker[];
	/** Blocker tedis aggregated over all roots, downstreamImpact desc. */
	blockerTedis: OrgGraphBlockerTedi[];
	/** Capability-stall rollup (best-effort; empty when links are too sparse). */
	capabilityStall: OrgGraphCapabilityStall[];
	/** False when no capability→objective→work edges were usable in this org. */
	capabilityLinksAvailable: boolean;
	counts: OrgGraphBlockerCounts;
	/** Best-effort notes (e.g. why capabilityStall is empty). */
	notes: string[];
}

export interface GetOrgGraphHealthParams {
	orgId: string;
	/** Narrow analysis to this canonical project id. */
	projectId?: string;
	/** Root blockers to return (default 20, max 100). */
	limit?: number;
	now?: string;
}

/** Read-only blocked-work dependency report over an organization's `blocks` graph. */
export async function getOrgGraphHealth(
	db: DbClient,
	params: GetOrgGraphHealthParams,
): Promise<OrgGraphHealthReport> {
	const { orgId, projectId } = params;
	const now = params.now ?? new Date().toISOString();
	const limit = Math.min(
		Math.max(1, params.limit ?? ORG_GRAPH_DEFAULT_LIMIT),
		ORG_GRAPH_MAX_LIMIT,
	);
	const { rootBlockers, blockerTedis, counts } = await getOrgGraphBlockers(
		db,
		orgId,
		projectId,
		limit,
	);

	// Missing capability links or a failed rollup must not hide the blocker report.
	const notes: string[] = [];
	let capabilityStall: OrgGraphCapabilityStall[] = [];
	let capabilityLinksAvailable = false;
	try {
		const result = await computeCapabilityStall(db, orgId, projectId);
		capabilityStall = result.rows;
		capabilityLinksAvailable = result.available;
		if (result.note) notes.push(result.note);
	} catch (error) {
		notes.push(
			`capabilityStall skipped: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	return {
		orgId,
		generatedAt: now,
		limit,
		rootBlockers,
		blockerTedis,
		capabilityStall,
		capabilityLinksAvailable,
		counts,
		notes,
	};
}
