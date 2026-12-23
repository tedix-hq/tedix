import { AUTHZ } from "../../orpc-authorization";
import { skipOutputValidation } from "../../orpc";
import { createOptimizationSignal } from "@tedix/db/queries/memory-graph/optimization-signals";
import { getGapStats } from "@tedix/db/queries/memory-graph/gaps";
import { listDomains } from "@tedix/db/queries/memory-graph/domains";
import { requireOrgId } from "../../org-scope";
import { searchFacts } from "@tedix/db/queries/memory-graph/fact-search";
import { optimizeBacklog } from "./graph-optimize-backlog";
import { optimizeExecute } from "./graph-optimize-execute";
import { authed } from "./policy-operations";

// =============================================================================
// OPTIMIZE (unified: curiosity + optimization signals)
// =============================================================================

const optimizeScan = authed.optimize.scan
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const tediId = input.tediId;

		// --- Optimization signals ---
		const signals: Array<{
			id: string;
			type: string;
			source: string;
			domain: string;
			evidence: string[];
			suggestedAction: string;
			estimatedImpact: number;
			estimatedEffort: number;
			roi: number;
			status: string;
			createdAt: string | null;
		}> = [];
		const domains = await listDomains(context.db, { organizationId: orgId });

		// Detect confidence mismatches
		for (const domain of domains) {
			if (input.domain && domain.name !== input.domain) continue;
			const facts = await searchFacts(context.db, {
				organizationId: orgId,
				domainId: domain.id,
				limit: 100,
			});
			if (facts.length >= 10) {
				const avgConf =
					facts.reduce((s, f) => s + f.confidence, 0) / facts.length;
				if (avgConf < 0.5) {
					const signal = await createOptimizationSignal(context.db, {
						id: crypto.randomUUID(),
						tediId: tediId ?? "org",
						organizationId: orgId,
						type: "confidence_mismatch",
						source: "self_detected",
						domain: domain.name,
						evidence: [
							`${facts.length} facts with avg confidence ${(avgConf * 100).toFixed(0)}%`,
						],
						suggestedAction: `Review and verify facts in "${domain.name}" — many facts but low confidence suggests outdated or unreliable knowledge`,
						estimatedImpact: 0.7,
						estimatedEffort: 0.4,
						roi: 1.75,
					});
					signals.push({
						id: signal.id,
						type: signal.type,
						source: signal.source,
						domain: signal.domain,
						evidence: signal.evidence,
						suggestedAction: signal.suggestedAction,
						estimatedImpact: signal.estimatedImpact,
						estimatedEffort: signal.estimatedEffort,
						roi: signal.roi,
						status: signal.status,
						createdAt: signal.createdAt,
					});
				}
			}
		}

		// Detect high gap counts
		const gapStats = await getGapStats(context.db, { organizationId: orgId });
		for (const [domainName, gapCount] of Object.entries(gapStats.byDomain)) {
			if (input.domain && domainName !== input.domain) continue;
			if (gapCount >= 3) {
				const signal = await createOptimizationSignal(context.db, {
					id: crypto.randomUUID(),
					tediId: tediId ?? "org",
					organizationId: orgId,
					type: "understanding_gap",
					source: "self_detected",
					domain: domainName,
					evidence: [`${gapCount} active knowledge gaps in "${domainName}"`],
					suggestedAction: `Prioritize gap resolution in "${domainName}" — ${gapCount} gaps indicate systematic knowledge deficit`,
					estimatedImpact: 0.8,
					estimatedEffort: 0.6,
					roi: 1.33,
				});
				signals.push({
					id: signal.id,
					type: signal.type,
					source: signal.source,
					domain: signal.domain,
					evidence: signal.evidence,
					suggestedAction: signal.suggestedAction,
					estimatedImpact: signal.estimatedImpact,
					estimatedEffort: signal.estimatedEffort,
					roi: signal.roi,
					status: signal.status,
					createdAt: signal.createdAt,
				});
			}
		}

		// --- Curiosity suggestions (low-coverage domains) ---
		const curiosities: Array<{
			topic: string;
			domain: string;
			reason: string;
			priority: number;
		}> = [];
		for (const domain of domains) {
			if (input.domain && domain.name !== input.domain) continue;
			const facts = await searchFacts(context.db, {
				organizationId: orgId,
				domainId: domain.id,
				limit: 1,
			});
			if (facts.length === 0) {
				curiosities.push({
					topic: `Explore ${domain.name}`,
					domain: domain.name,
					reason: `Zero facts in domain "${domain.name}" — complete blind spot`,
					priority: 0.9,
				});
			}
		}
		curiosities.sort((a, b) => b.priority - a.priority);
		return {
			signals,
			curiosities: curiosities.slice(0, 10),
		};
	});

export const optimizeRoute = {
	scan: optimizeScan,
	backlog: skipOutputValidation(optimizeBacklog),
	execute: optimizeExecute,
};
