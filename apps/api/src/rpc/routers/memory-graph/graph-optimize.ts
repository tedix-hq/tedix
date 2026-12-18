import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError, skipOutputValidation } from "../../orpc";
import {
	createCuriosityItem,
	getNextCuriosityItem,
	listCuriosityQueue,
	updateCuriosityStatus,
} from "@tedix/db/queries/memory-graph/curiosity";
import {
	createOptimizationSignal,
	getOptimizationBacklog,
	listOptimizationSignals,
	optimizationSignalExists,
	updateSignalStatus,
} from "@tedix/db/queries/memory-graph/optimization-signals";
import { getGapStats } from "@tedix/db/queries/memory-graph/gaps";
import { listDomains } from "@tedix/db/queries/memory-graph/domains";
import { requireOrgId } from "../../org-scope";
import { searchFacts } from "@tedix/db/queries/memory-graph/fact-search";
import {
	toCuriosityStatus,
	toOptimizationSignalStatus,
} from "./graph-read-state";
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

export const optimizeBacklog = authed.optimize.backlog
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);

		// Curiosity items
		const curiosityStatus = toCuriosityStatus(input.status);
		const optimizationStatus = toOptimizationSignalStatus(input.status);
		const curiosityItems =
			input.type === "all" || input.type === "curiosity"
				? await listCuriosityQueue(
						context.db,
						{ organizationId: orgId },
						{
							tediId: input.tediId,
							status: curiosityStatus,
							limit: input.limit,
						},
					)
				: [];

		// Optimization signals
		const optimizationSignals =
			input.type === "all" || input.type === "optimization"
				? await (optimizationStatus
						? listOptimizationSignals(
								context.db,
								{ organizationId: orgId },
								{
									tediId: input.tediId,
									status: optimizationStatus,
									limit: input.limit,
								},
							)
						: getOptimizationBacklog(
								context.db,
								{ organizationId: orgId },
								{
									tediId: input.tediId,
									limit: input.limit,
								},
							))
				: [];
		return {
			curiosityItems,
			optimizationSignals: optimizationSignals.map((s) => ({
				id: s.id,
				type: s.type,
				source: s.source,
				domain: s.domain,
				evidence: s.evidence,
				suggestedAction: s.suggestedAction,
				estimatedImpact: s.estimatedImpact,
				estimatedEffort: s.estimatedEffort,
				roi: s.roi,
				status: s.status,
				createdAt: s.createdAt,
			})),
		};
	});

export const optimizeExecute = authed.optimize.execute
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		switch (input.action) {
			case "create_curiosity": {
				if (!input.topic || !input.domain || !input.reason || !input.tediId) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"create_curiosity requires topic, domain, reason, and tediId",
					);
				}
				const item = await createCuriosityItem(context.db, {
					id: crypto.randomUUID(),
					tediId: input.tediId,
					organizationId: orgId,
					topic: input.topic,
					domain: input.domain,
					reason: input.reason,
					priority: input.priority ?? 0.5,
					source: input.source ?? "human_request",
				});
				return {
					success: true,
					item,
					review: null,
				};
			}
			case "next_curiosity": {
				const item = await getNextCuriosityItem(
					context.db,
					{ organizationId: orgId },
					input.tediId,
				);
				return {
					success: true,
					item: item ?? null,
					review: null,
				};
			}
			case "complete_curiosity": {
				if (!input.id) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"complete_curiosity requires id",
					);
				}
				await updateCuriosityStatus(
					context.db,
					{ organizationId: orgId },
					input.id,
					"completed",
					{
						factsLearned: input.factsLearned,
						gapsFound: input.gapsFound,
					},
				);
				return {
					success: true,
					item: null,
					review: null,
				};
			}
			case "execute_signal": {
				if (!input.id) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"execute_signal requires id",
					);
				}
				const tenantScope = { organizationId: orgId };
				const updated = await updateSignalStatus(
					context.db,
					tenantScope,
					input.id,
					"executing",
				);
				if (!updated) {
					if (
						!(await optimizationSignalExists(context.db, tenantScope, input.id))
					) {
						throw createError(
							ErrorCodes.NOT_FOUND,
							"Optimization signal not found",
						);
					}
					throw createError(
						ErrorCodes.CONFLICT,
						"Optimization signal is already resolved",
					);
				}
				return {
					success: true,
					item: null,
					review: null,
				};
			}
			case "review": {
				const completed = await listOptimizationSignals(
					context.db,
					{ organizationId: orgId },
					{
						tediId: input.tediId,
						status: "completed",
					},
				);
				const avgRoi =
					completed.length > 0
						? completed.reduce((s, c) => s + c.roi, 0) / completed.length
						: 0;
				return {
					success: true,
					item: null,
					review: {
						completed: completed.length,
						averageRoi: avgRoi,
						topImprovements: completed
							.sort((a, b) => b.roi - a.roi)
							.slice(0, 5)
							.map((s) => ({
								id: s.id,
								type: s.type,
								domain: s.domain,
								suggestedAction: s.suggestedAction,
								roi: s.roi,
							})),
					},
				};
			}
			default:
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Unknown action: ${input.action}`,
				);
		}
	});

export const optimizeRoute = {
	scan: optimizeScan,
	backlog: skipOutputValidation(optimizeBacklog),
	execute: optimizeExecute,
};
