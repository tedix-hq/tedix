import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { listUnapprovedRuleRefs } from "@tedix/db/queries/unapproved-rule-report";
import {
	getGraphDbSecrets,
	runCypherWithParams,
} from "../integrations/graph-db/client";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

const MAX_RULES = 5_000;
const RULES_PER_QUERY = 500;

/**
 * How many unapproved learned rules the memory graph still holds as current:
 * a node with neither an archived date nor a validity end. Reads both stores.
 */
export async function runUnapprovedRulesInGraph(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { db, env } = input.context;
	// An unconfigured graph answers with no rows, which would count as zero.
	if (!getGraphDbSecrets(env)) throw new Error("The graph is not configured");
	const found = await listUnapprovedRuleRefs(db, { limit: MAX_RULES + 1 });
	const rules = found.slice(0, MAX_RULES);
	const states = new Map<string, string>();
	let read = 0;
	while (read < rules.length && Date.now() < input.deadline) {
		const batch = rules.slice(read, read + RULES_PER_QUERY);
		const nodes = await runCypherWithParams(
			env,
			`UNWIND $rules AS rule
			MATCH (f:Fact {id: rule.id, orgId: rule.orgId})
			RETURN f.id AS id,
				f.archivedAt IS NULL AND f.validTo IS NULL AS current`,
			{ rules: batch.map((r) => ({ id: r.id, orgId: r.organizationId })) },
		);
		for (const node of nodes)
			states.set(String(node.id), node.current ? "current" : "not_current");
		read += batch.length;
	}

	const organizations = new Map<
		string,
		{
			unapproved: number;
			markedCurrent: number;
			markedCurrentPrivate: number;
			markedCurrentSuperseded: number;
			missingFromGraph: number;
		}
	>();
	let example: ProductionReportRow | null = null;
	for (const rule of rules.slice(0, read)) {
		const counts = organizations.get(rule.organizationId) ?? {
			unapproved: 0,
			markedCurrent: 0,
			markedCurrentPrivate: 0,
			markedCurrentSuperseded: 0,
			missingFromGraph: 0,
		};
		organizations.set(rule.organizationId, counts);
		counts.unapproved += 1;
		const state = states.get(rule.id);
		if (!state) counts.missingFromGraph += 1;
		if (state !== "current") continue;
		counts.markedCurrent += 1;
		if (rule.visibility === "private") counts.markedCurrentPrivate += 1;
		if (rule.reviewStatus === "superseded") counts.markedCurrentSuperseded += 1;
		// A shared rule of the caller's own organization, to check what agents get.
		if (
			!example &&
			rule.organizationId === input.organizationId &&
			rule.visibility !== "private"
		)
			example = { check: "example", factId: rule.id };
	}
	const perOrganization = [...organizations].map(
		([organizationId, counts]) => ({
			check: "organization",
			organizationId,
			...counts,
		}),
	);
	const total = (key: "unapproved" | "markedCurrent" | "missingFromGraph") =>
		perOrganization.reduce((sum, row) => sum + row[key], 0);
	return {
		rows: [
			{
				check: "total",
				unapproved: total("unapproved"),
				markedCurrent: total("markedCurrent"),
				missingFromGraph: total("missingFromGraph"),
			},
			...(example ? [example] : []),
			...perOrganization,
		],
		complete: read === rules.length && found.length <= MAX_RULES,
		nextCursor: null,
		store: "postgres",
	};
}
