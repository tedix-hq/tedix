/**
 * Drizzle Relations v2: cognition domain.
 *
 * Imported directly by the composition root; do not add a barrel.
 */

import type { D1RelationsBuilder } from "../relations";

export const cognitionRelations = (r: D1RelationsBuilder) => ({
	// COGNITIVE STACK
	// =========================================================================

	knowledgeEntries: {
		organization: r.one.organizations({
			from: r.knowledgeEntries.organizationId,
			to: r.organizations.id,
		}),
		tedi: r.one.tedis({
			from: [r.knowledgeEntries.organizationId, r.knowledgeEntries.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		domain: r.one.memoryDomains({
			from: [r.knowledgeEntries.organizationId, r.knowledgeEntries.domainId],
			to: [r.memoryDomains.organizationId, r.memoryDomains.id],
		}),
	},

	skillEntries: {
		app: r.one.apps({
			from: [r.skillEntries.organizationId, r.skillEntries.appId],
			to: [r.apps.organizationId, r.apps.id],
		}),
		organization: r.one.organizations({
			from: r.skillEntries.organizationId,
			to: r.organizations.id,
		}),
		tedi: r.one.tedis({
			from: [r.skillEntries.organizationId, r.skillEntries.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		domain: r.one.memoryDomains({
			from: [r.skillEntries.organizationId, r.skillEntries.domainId],
			to: [r.memoryDomains.organizationId, r.memoryDomains.id],
		}),
		muscleMemory: r.many.tediMuscleMemory(),
		runs: r.many.skillRuns(),
	},

	skillRuns: {
		skill: r.one.skillEntries({
			from: [r.skillRuns.organizationId, r.skillRuns.skillId],
			to: [r.skillEntries.organizationId, r.skillEntries.id],
		}),
		tedi: r.one.tedis({
			from: [r.skillRuns.organizationId, r.skillRuns.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.skillRuns.organizationId,
			to: r.organizations.id,
		}),
		artifacts: r.many.skillRunArtifacts({
			from: r.skillRuns.id,
			to: r.skillRunArtifacts.runId,
		}),
	},

	skillRunArtifacts: {
		run: r.one.skillRuns({
			from: r.skillRunArtifacts.runId,
			to: r.skillRuns.id,
		}),
	},

	tediMuscleMemory: {
		tedi: r.one.tedis({
			from: [r.tediMuscleMemory.organizationId, r.tediMuscleMemory.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediMuscleMemory.organizationId,
			to: r.organizations.id,
		}),
		sourceSkill: r.one.skillEntries({
			from: [
				r.tediMuscleMemory.organizationId,
				r.tediMuscleMemory.sourceSkillId,
			],
			to: [r.skillEntries.organizationId, r.skillEntries.id],
		}),
	},

	// =========================================================================
	// MEMORY GRAPH
	// =========================================================================

	memoryDomains: {
		organization: r.one.organizations({
			from: r.memoryDomains.organizationId,
			to: r.organizations.id,
		}),
		facts: r.many.memoryFacts(),
		knowledgeEntries: r.many.knowledgeEntries(),
		skillEntries: r.many.skillEntries(),
		expertise: r.many.tediExpertise({
			from: r.memoryDomains.id,
			to: r.tediExpertise.domainId,
		}),
	},

	memoryFacts: {
		organization: r.one.organizations({
			from: r.memoryFacts.organizationId,
			to: r.organizations.id,
		}),
		tedi: r.one.tedis({
			from: [r.memoryFacts.organizationId, r.memoryFacts.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		domain: r.one.memoryDomains({
			from: [r.memoryFacts.organizationId, r.memoryFacts.domainId],
			to: [r.memoryDomains.organizationId, r.memoryDomains.id],
		}),
		sourceEdges: r.many.memoryEdges({
			from: r.memoryFacts.id,
			to: r.memoryEdges.sourceFactId,
			alias: "sourceEdge",
		}),
		targetEdges: r.many.memoryEdges({
			from: r.memoryFacts.id,
			to: r.memoryEdges.targetFactId,
			alias: "targetEdge",
		}),
	},

	memoryEdges: {
		sourceFact: r.one.memoryFacts({
			from: r.memoryEdges.sourceFactId,
			to: r.memoryFacts.id,
			alias: "sourceEdge",
		}),
		targetFact: r.one.memoryFacts({
			from: r.memoryEdges.targetFactId,
			to: r.memoryFacts.id,
			alias: "targetEdge",
		}),
	},

	tediExpertise: {
		tedi: r.one.tedis({
			from: r.tediExpertise.tediId,
			to: r.tedis.id,
		}),
		domain: r.one.memoryDomains({
			from: r.tediExpertise.domainId,
			to: r.memoryDomains.id,
		}),
	},

	tediCuriosityQueue: {
		tedi: r.one.tedis({
			from: [r.tediCuriosityQueue.organizationId, r.tediCuriosityQueue.tediId],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediCuriosityQueue.organizationId,
			to: r.organizations.id,
		}),
	},

	tediOptimizationSignals: {
		tedi: r.one.tedis({
			from: [
				r.tediOptimizationSignals.organizationId,
				r.tediOptimizationSignals.tediId,
			],
			to: [r.tedis.organizationId, r.tedis.id],
		}),
		organization: r.one.organizations({
			from: r.tediOptimizationSignals.organizationId,
			to: r.organizations.id,
		}),
	},
});
