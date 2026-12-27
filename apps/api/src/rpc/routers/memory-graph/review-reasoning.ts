import { organizationMemoryWriter } from "../../../services/organization-memory-binding";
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
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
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

export // =============================================================================
// OPINE
// =============================================================================

const opine = authed.opine
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (input.tediId !== undefined) {
			const tedi = await getTediByIdForOrganization(
				context.db,
				input.tediId,
				orgId,
			);
			if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
		}

		// An authenticated tedi principal is its own visibility scope: when the
		// caller omits tediId, derive it from the tedi JWT so the tedi still
		// sees its own private facts. Everyone else gets the least-privileged
		// org + shared read (see isMemorySearchFactEligible).
		const tediId = input.tediId ?? context.tediId;

		// D1 owns authorization and durable facts. Agent Memory recall is added
		// by the Tedi runtime as untrusted semantic context, never as an API-side
		// authorization or persistence decision.
		const d1Facts = await searchFactsWithVisibility(context.db, {
			organizationId: orgId,
			visibilityTediId: tediId,
			limit: 30,
			minConfidence: 0.3,
		});
		const relevantFacts = d1Facts.map((fact) => ({
			factId: fact.id,
			score: fact.confidence,
		}));

		// Hydrate facts. getFactById applies no eligibility rules, so re-check
		// every hydrated fact against the caller's effective tedi identity —
		// a vector or D1 hit is not an authorization decision. Ineligible
		// facts (another tedi's private facts, wrong org, archived/invalidated,
		// graph anchors) are silently excluded, never errored.
		const facts = (
			await Promise.all(
				relevantFacts.map((r) =>
					getFactById(context.db, { organizationId: orgId }, r.factId),
				),
			)
		).filter(
			(f): f is Exclude<typeof f, null | undefined> =>
				f != null && isMemorySearchFactEligible(f, { orgId, tediId }),
		);

		// Classify as supporting/contradicting (simple heuristic)
		const contrastMarker = /\b(?:but|however)\b/i;
		const supporting = facts.filter((f) => !contrastMarker.test(f.content));
		const contradicting = facts.filter((f) => contrastMarker.test(f.content));

		// Score
		const total = supporting.length + contradicting.length || 1;
		const factSupport = supporting.length / total;
		const now = Date.now();
		let recencySum = 0;
		let datedFactCount = 0;
		for (const fact of facts) {
			if (fact.createdAt == null) continue;
			const createdAt = Date.parse(fact.createdAt);
			if (!Number.isFinite(createdAt)) continue;
			const daysOld = (now - createdAt) / (1000 * 60 * 60 * 24);
			recencySum += Math.max(0, 1 - daysOld / 365);
			datedFactCount += 1;
		}
		const factRecency = recencySum / (datedFactCount || 1);
		const contradictionPenalty = contradicting.length / total;
		const overall =
			factSupport * 0.4 +
			factRecency * 0.2 +
			(1 - contradictionPenalty) * 0.2 +
			0.5 * 0.2;
		const stance =
			overall > 0.8
				? ("strong" as const)
				: overall > 0.6
					? ("moderate" as const)
					: overall > 0.4
						? ("uncertain" as const)
						: ("conflicted" as const);

		// Build opinion content
		const opinionContent = `Opinion on: "${input.question}" — Stance: ${stance} (score: ${overall.toFixed(2)}). Based on ${supporting.length} supporting and ${contradicting.length} contradicting facts.`;

		// Determine domain from most common domain in relevant facts
		const domainCounts: Record<string, number> = {};
		for (const f of facts) {
			if (f.domainId)
				domainCounts[f.domainId] = (domainCounts[f.domainId] ?? 0) + 1;
		}
		const topDomainId = Object.entries(domainCounts).sort(
			(a, b) => b[1] - a[1],
		)[0]?.[0];

		// Store as opinion fact
		const opinion = await organizationMemoryWriter(
			context,
			"memory_graph_opine",
		).create({
			id: crypto.randomUUID(),
			organizationId: orgId,
			tediId: tediId ?? null,
			domainId: topDomainId ?? null,
			content: opinionContent,
			factType: "opinion",
			confidence: overall,
			source: "reflection",
			metadata: {
				question: input.question,
				supportingFactIds: supporting.map((f) => f.id),
				contradictingFactIds: contradicting.map((f) => f.id),
				confidenceBreakdown: {
					factSupport,
					factRecency,
					contradictionPenalty,
					domainExpertise: 0.5,
				},
				stance,
				lastReviewed: new Date().toISOString(),
			},
			visibility: tediId ? "private" : "org",
			accessCount: 0,
		});
		return {
			opinion,
			stance,
			supportingCount: supporting.length,
			contradictingCount: contradicting.length,
		};
	});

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
