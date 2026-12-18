import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import {
	archiveLowConfidence,
	decayConfidence,
	expireProbation,
	promoteFromProbation,
} from "@tedix/db/queries/memory-graph/fact-lifecycle";
import { consolidateMemory } from "@tedix/db/queries/memory-graph/consolidation";
import { backgroundOrganizationMemoryRecorder } from "../services/organization-memory-binding";

export async function consolidateReflectedFacts(
	step: WorkflowStep,
	db: DbClient,
	organizationId: string,
	tediId: string | undefined,
) {
	const confidenceUpdated = await step.do(
		"decay-confidence",
		{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
		() => decayConfidence(db, { organizationId }, 0.995, 0.1),
	);

	const archiveResult = await step.do(
		"archive-stale",
		{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
		() =>
			archiveLowConfidence(
				db,
				{ organizationId },
				0.15,
				undefined,
				backgroundOrganizationMemoryRecorder(
					db,
					"memory-reflection-workflow:archiveLowConfidence",
					"archive",
				),
			),
	);

	const probationPromoted = await step.do(
		"promote-probation",
		{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
		() =>
			promoteFromProbation(
				db,
				{ organizationId },
				1,
				backgroundOrganizationMemoryRecorder(
					db,
					"memory-reflection-workflow:promoteFromProbation",
					"promote",
				),
			),
	);

	const probationExpireResult = await step.do(
		"expire-probation",
		{ retries: { limit: 2, delay: "2 seconds" }, timeout: "30 seconds" },
		() =>
			expireProbation(
				db,
				{ organizationId },
				7,
				backgroundOrganizationMemoryRecorder(
					db,
					"memory-reflection-workflow:expireProbation",
					"expire",
				),
			),
	);

	await step.do(
		"consolidate-observations",
		{ retries: { limit: 2, delay: "5 seconds" }, timeout: "2 minutes" },
		() => consolidateMemory(db, { organizationId }, { tediId }),
	);

	return {
		confidenceUpdated,
		factsArchived: archiveResult.count,
		probationPromoted,
		probationExpired: probationExpireResult.count,
	};
}

export interface ConsolidationTransitions {
	/** Probation facts promoted to active. */
	promoted: number;
	/** Confidence decay is continuous; there is no discrete demotion yet. */
	demoted: number;
	/** Near-duplicates merged (loser invalidated with a supersedes edge). */
	merged: number;
	/** Low-confidence archives + expired probation facts. */
	archived: number;
	total: number;
}

export function summarizeConsolidationTransitions(input: {
	probationPromoted: number;
	duplicatesMerged: number;
	factsArchived: number;
	probationExpired: number;
	demoted?: number;
}): ConsolidationTransitions {
	const promoted = Math.max(input.probationPromoted, 0);
	const demoted = Math.max(input.demoted ?? 0, 0);
	const merged = Math.max(input.duplicatesMerged, 0);
	const archived =
		Math.max(input.factsArchived, 0) + Math.max(input.probationExpired, 0);
	return {
		promoted,
		demoted,
		merged,
		archived,
		total: promoted + demoted + merged + archived,
	};
}
