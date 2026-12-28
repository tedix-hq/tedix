import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { autoLinkFactsWithJev } from "../../../services/jev-graph-auto-linking";
import {
	countEdgesForFact,
	createEdge,
} from "@tedix/db/queries/memory-graph/edges";
import {
	getFactById,
	recordFactUsage,
} from "@tedix/db/queries/memory-graph/facts";
import { searchFactsWithVisibility } from "@tedix/db/queries/memory-graph/fact-search";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { isMemorySearchFactEligible } from "../../../services/memory-search-filter";
import { withOrg } from "../../org-scope";
import { authed } from "./policy-operations";

export // =============================================================================
// LINK
// =============================================================================

const link = authed.link
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (input.mode === "auto") {
			let domainId: string | undefined;
			if (input.domain) {
				const d = await getOrCreateDomain(
					context.db,
					{ organizationId: orgId },
					input.domain,
				);
				domainId = d.id;
			}
			const result = await autoLinkFactsWithJev({
				db: context.db,
				env: context.env,
				context: {
					organizationId: orgId,
					tediId: context.tediId,
					runId: crypto.randomUUID(),
				},
				scope: { organizationId: orgId, tediId: context.tediId, domainId },
				dryRun: input.dryRun,
			});
			return { proposals: result.proposals };
		}

		// Manual mode
		if (!input.sourceFactId || !input.targetFactId || !input.relationType) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Manual mode requires sourceFactId, targetFactId, and relationType",
			);
		}
		const eligibility = { orgId, tediId: context.tediId };
		const sourceFact = await getFactById(
			context.db,
			{ organizationId: orgId },
			input.sourceFactId,
		);
		if (!sourceFact || !isMemorySearchFactEligible(sourceFact, eligibility))
			throw createError(ErrorCodes.NOT_FOUND, "Source fact not found");
		const targetFact = await getFactById(
			context.db,
			{ organizationId: orgId },
			input.targetFactId,
		);
		if (!targetFact || !isMemorySearchFactEligible(targetFact, eligibility))
			throw createError(ErrorCodes.NOT_FOUND, "Target fact not found");
		const MAX_EDGES_PER_FACT = 20;
		const edgeCount = await countEdgesForFact(
			context.db,
			{ organizationId: orgId },
			input.sourceFactId,
		);
		if (edgeCount >= MAX_EDGES_PER_FACT) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Fact has reached max edge limit (${MAX_EDGES_PER_FACT})`,
			);
		}
		const edge = await createEdge(
			context.db,
			{ organizationId: orgId },
			{
				id: crypto.randomUUID(),
				sourceFactId: input.sourceFactId,
				targetFactId: input.targetFactId,
				relationType: input.relationType,
				strength: 0.8,
				context: input.context ?? null,
			},
		);
		return {
			edges: [edge],
		};
	});

// =============================================================================
// SYNTHESIZE
// =============================================================================

export // =============================================================================
// SYNTHESIZE
// =============================================================================

const synthesize = authed.synthesize
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const domain = await getOrCreateDomain(
			context.db,
			{ organizationId: orgId },
			input.domain,
		);
		// The caller reads as itself: org and shared facts, plus a tedi's own
		// private ones.
		const { tediId } = context;
		const facts = (
			await searchFactsWithVisibility(context.db, {
				organizationId: orgId,
				visibilityTediId: tediId,
				domainId: domain.id,
				limit: 200,
			})
		).filter((fact) => isMemorySearchFactEligible(fact, { orgId, tediId }));

		// Group by fact type
		const grouped: Record<string, typeof facts> = {};
		for (const fact of facts) {
			const type = fact.factType;
			if (!grouped[type]) grouped[type] = [];
			grouped[type]!.push(fact);
		}
		const gaps = grouped.gap ?? [];
		const opinions = grouped.opinion ?? [];
		const decisions = grouped.decision ?? [];
		const patterns = grouped.pattern ?? [];
		const technical = grouped.technical ?? [];
		const procedural = grouped.procedural ?? [];
		const other = facts.filter(
			(f) =>
				![
					"gap",
					"opinion",
					"decision",
					"pattern",
					"technical",
					"procedural",
				].includes(f.factType),
		);

		// Build narrative
		const sections: string[] = [];
		sections.push(`## ${input.domain} Knowledge Synthesis`);
		sections.push(
			`*${facts.length} facts across ${Object.keys(grouped).length} types*\n`,
		);
		if (decisions.length > 0) {
			sections.push(`### Key Decisions (${decisions.length})`);
			for (const f of decisions) sections.push(`- ${f.summary ?? f.content}`);
			sections.push("");
		}
		if (patterns.length > 0) {
			sections.push(`### Patterns & Gotchas (${patterns.length})`);
			for (const f of patterns) sections.push(`- ${f.summary ?? f.content}`);
			sections.push("");
		}
		if (technical.length > 0) {
			sections.push(`### Technical Details (${technical.length})`);
			for (const f of technical) sections.push(`- ${f.summary ?? f.content}`);
			sections.push("");
		}
		if (procedural.length > 0) {
			sections.push(`### Procedures (${procedural.length})`);
			for (const f of procedural) sections.push(`- ${f.summary ?? f.content}`);
			sections.push("");
		}
		if (gaps.length > 0) {
			sections.push(`### Known Gaps (${gaps.length})`);
			for (const f of gaps) sections.push(`- ⚠️ ${f.summary ?? f.content}`);
			sections.push("");
		}
		if (opinions.length > 0) {
			sections.push(`### Opinions (${opinions.length})`);
			for (const f of opinions) sections.push(`- ${f.summary ?? f.content}`);
			sections.push("");
		}
		if (other.length > 0) {
			sections.push(`### Other (${other.length})`);
			for (const f of other) sections.push(`- ${f.summary ?? f.content}`);
			sections.push("");
		}

		// Low-confidence facts as open questions
		const lowConf = facts.filter(
			(f) => f.confidence < 0.5 && f.factType !== "gap",
		);
		if (lowConf.length > 0) {
			sections.push(
				`### Open Questions (${lowConf.length} low-confidence facts)`,
			);
			for (const f of lowConf)
				sections.push(
					`- ${f.summary ?? f.content} (confidence: ${Math.round(f.confidence * 100)}%)`,
				);
		}
		return {
			domain: input.domain,
			narrative: sections.join("\n"),
			factCount: facts.length,
			gapCount: gaps.length,
		};
	});

// =============================================================================
// OPINE
// =============================================================================

// =============================================================================
// FEEDBACK (retrieval→usage correlation)
// =============================================================================

export // =============================================================================
// FEEDBACK (retrieval→usage correlation)
// =============================================================================

const feedback = authed.feedback
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const updated = await recordFactUsage(
			context.db,
			{ organizationId: context.organizationId },
			input.factIds,
			input.signal,
		);
		return {
			updated,
		};
	});

// =============================================================================
// GRAPH DB QUERIES (Neo4j-powered)
// =============================================================================
