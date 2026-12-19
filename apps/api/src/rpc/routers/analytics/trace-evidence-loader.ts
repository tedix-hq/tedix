import type { TraceEvidenceSummary } from "@tedix/api-contract/schemas/tedi-observability-schemas";
import {
	listAnalyticsRationaleEvidence,
	listAnalyticsRuntimeTraceEvidence,
} from "@tedix/db/queries/analytics-audit/evidence";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	hasWorkersObservabilityConfig,
	queryWorkersTraceEvidence,
} from "../../../lib/workers-observability";
import type { BaseContext } from "../../orpc";
import { uniqueStrings } from "./audit-resources";
import {
	applyCloudflareTraceEvidence,
	applyDurableCognitionEvidence,
	buildTraceEvidenceSummary,
	type DurableRationaleEvidenceRow,
	type RuntimeTraceEvidenceRow,
} from "./trace-evidence";
import { ACTIVITY_REVIEW_TRACE_FRESHNESS_MAX_LAG_MS } from "./trace-evidence-coverage";

export async function loadTraceEvidenceSummaries(
	context: BaseContext,
	organizationId: string | undefined,
	traceIds: string[],
	fromMs: number,
	toMs: number,
): Promise<Map<string, TraceEvidenceSummary>> {
	const uniqueTraceIds = uniqueStrings(traceIds).slice(0, 100);
	if (!organizationId || uniqueTraceIds.length === 0) return new Map();
	const rows = await listAnalyticsRuntimeTraceEvidence(context.db, {
		organizationId,
		traceIds: uniqueTraceIds,
		limit: 2000,
	});
	const byTrace = new Map<string, RuntimeTraceEvidenceRow[]>();
	for (const row of rows) {
		if (!row.traceId) continue;
		byTrace.set(row.traceId, [...(byTrace.get(row.traceId) ?? []), row]);
	}
	const summaries = new Map<string, TraceEvidenceSummary>();
	for (const traceId of uniqueTraceIds) {
		summaries.set(
			traceId,
			buildTraceEvidenceSummary(traceId, byTrace.get(traceId) ?? []),
		);
	}
	const decisionIds = uniqueStrings(
		Array.from(summaries.values()).flatMap(
			(summary) => summary.cognition.decisionIds,
		),
	).slice(0, 200);
	if (decisionIds.length > 0) {
		const rationaleRows = await listAnalyticsRationaleEvidence(context.db, {
			organizationId,
			decisionIds,
		});
		const rationaleRowsById = new Map(
			rationaleRows.map((row) => [row.id, row as DurableRationaleEvidenceRow]),
		);
		for (const [traceId, summary] of summaries.entries()) {
			const durableRecords = summary.cognition.decisionIds
				.map((decisionId) => rationaleRowsById.get(decisionId))
				.filter((row): row is DurableRationaleEvidenceRow => !!row);
			if (durableRecords.length > 0) {
				summaries.set(
					traceId,
					applyDurableCognitionEvidence(summary, durableRecords),
				);
			}
		}
	}

	if (hasWorkersObservabilityConfig(context.env)) {
		try {
			const cloudflareEvidence = await queryWorkersTraceEvidence(context.env, {
				fromMs: fromMs - ACTIVITY_REVIEW_TRACE_FRESHNESS_MAX_LAG_MS,
				toMs: toMs + ACTIVITY_REVIEW_TRACE_FRESHNESS_MAX_LAG_MS,
				traceIds: uniqueTraceIds,
			});
			for (const [traceId, summary] of summaries.entries()) {
				summaries.set(
					traceId,
					applyCloudflareTraceEvidence(
						summary,
						cloudflareEvidence.get(traceId),
					),
				);
			}
		} catch (error) {
			console.error("[Analytics] Workers trace evidence join failed", {
				exception: safeExceptionTopology(error),
			});
		}
	}
	return summaries;
}
