/**
 * Decision history returned with a new rationale record: contrastive prior
 * decisions in the same category, recent failures, and the last attempt of
 * the same action.
 */

import { isPlatformPrincipal } from "@tedix/auth/types";
import {
	getLastAttemptByAction,
	getRecentCompletedByCategory,
	getRecentFailedByCategory,
} from "@tedix/db/queries/rationale-records/reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { resolveDecisionReader } from "../../services/decision-reader";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../orpc";

export interface RationaleDecisionHistory {
	priorDecisions: Array<{
		action: string;
		outcomeStatus: string;
		outcome: string;
		confidence: number;
	}>;
	recentFailures: Array<{
		action: string;
		outcome: string;
		confidence: number;
		createdAt: string;
	}>;
	lastAttempt: {
		action: string;
		outcomeStatus: string;
		outcome: string;
		confidence: number;
		createdAt: string;
	} | null;
}

export async function loadRationaleDecisionHistory(
	context: BaseContext,
	input: { tediId: string; orgId: string; category: string; action: string },
): Promise<RationaleDecisionHistory> {
	// The read-backs below return a tedi's past decisions, so the tedi must
	// be the caller's own; the body id alone proves nothing.
	const historyVisible =
		isPlatformPrincipal(context) ||
		Boolean(
			await getTediByIdForOrganization(
				context.db,
				input.tediId,
				input.orgId,
			).catch(() => null),
		);

	const reader = await resolveDecisionReader(context, input.tediId);

	// Retrieve recent completed rationale records in the same category
	// for contrastive examples (what worked, what failed)
	let priorDecisions: RationaleDecisionHistory["priorDecisions"] = [];
	try {
		const recent = historyVisible
			? await getRecentCompletedByCategory(
					context.db,
					input.tediId,
					input.category,
					5,
					reader,
				)
			: [];
		priorDecisions = recent.map((r) => ({
			action: r.action,
			outcomeStatus: r.outcomeStatus,
			outcome: (r.outcome ?? "").slice(0, 200),
			confidence: r.confidence,
		}));
	} catch (err) {
		if (context.env.ENVIRONMENT === "development") {
			console.warn("[RationaleCreate] Failed to retrieve prior decisions", {
				exception: safeExceptionTopology(err),
			});
		}
	}

	// Hard-wired failure retrieval — the tedi must see its failure
	// history before making decisions. This is structural, not optional retrieval.
	let recentFailures: RationaleDecisionHistory["recentFailures"] = [];
	let lastAttempt: RationaleDecisionHistory["lastAttempt"] = null;

	try {
		const [failures, prior] = await Promise.all([
			historyVisible
				? getRecentFailedByCategory(
						context.db,
						input.tediId,
						input.category,
						3,
						reader,
					)
				: [],
			historyVisible
				? getLastAttemptByAction(context.db, input.tediId, input.action, reader)
				: null,
		]);
		recentFailures = failures.map((r) => ({
			action: r.action,
			outcome: (r.outcome ?? "").slice(0, 300),
			confidence: r.confidence,
			createdAt: r.createdAt,
		}));
		if (prior) {
			lastAttempt = {
				action: prior.action,
				outcomeStatus: prior.outcomeStatus,
				outcome: (prior.outcome ?? "").slice(0, 300),
				confidence: prior.confidence,
				createdAt: prior.createdAt,
			};
		}
	} catch (err) {
		if (context.env.ENVIRONMENT === "development") {
			console.warn("[RationaleCreate] Failed to retrieve failure context", {
				exception: safeExceptionTopology(err),
			});
		}
	}

	return { priorDecisions, recentFailures, lastAttempt };
}
