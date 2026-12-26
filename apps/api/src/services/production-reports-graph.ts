import { readUnrepairedMemoryKeys } from "@tedix/db/queries/legacy-cleanup-preflight-reports";
import { runCypherWithParams } from "../integrations/graph-db/client";
import { FACT_EDGE_TYPES } from "../integrations/graph-record-reads";
import type {
	ProductionReportRunInput,
	ProductionReportRun,
} from "./production-reports-types";

// Each aggregate returns one row even for an empty graph. A missing row is
// an unavailable read, never evidence that a repair is safe.
export async function runGraphOnlyMemory({
	context,
	deadline,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const organizations = await readUnrepairedMemoryKeys(context.db);
	if (organizations.length !== 14)
		throw new Error(
			"Graph comparison cohort changed. Expected 14 organizations.",
		);
	const results = await runCypherWithParams(
		context.env,
		`
UNWIND $organizations AS org
WITH org, org.organizationId AS oid
CALL {
 WITH org, oid
 MATCH (f:Fact {orgId:oid})
 WHERE f.id IS NULL OR NOT (f.id IN org.facts)
 RETURN count(f) AS facts
}
CALL {
 WITH org, oid
 MATCH (d:Decision {orgId:oid})
 WHERE d.id IS NULL OR NOT (d.id IN org.decisions)
 RETURN count(d) AS decisions
}
CALL {
 WITH org, oid
 MATCH (a:Fact {orgId:oid})-[r:${FACT_EDGE_TYPES}]->(b:Fact {orgId:oid})
 WHERE a.id IS NULL OR b.id IS NULL OR NOT ([a.id,b.id,type(r)] IN org.links)
 RETURN count(DISTINCT [a.id,b.id,type(r)]) AS links
}
RETURN oid AS organizationId,facts,decisions,links ORDER BY organizationId`,
		{ organizations },
		AbortSignal.timeout(Math.max(1, deadline - Date.now())),
	);
	const expected = new Set(organizations.map((o) => o.organizationId));
	const rows = results.map(({ organizationId, facts, decisions, links }) => {
		if (typeof organizationId !== "string" || !expected.delete(organizationId))
			throw new Error("Unexpected graph comparison scope");
		return {
			organizationId,
			facts: count(facts),
			decisions: count(decisions),
			links: count(links),
		};
	});
	if (expected.size || Date.now() >= deadline)
		throw new Error("Incomplete graph comparison");
	return { rows, complete: true, nextCursor: null, store: "postgres + neo4j" };
}

function count(value: unknown) {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error("Invalid graph count");
	return value;
}
