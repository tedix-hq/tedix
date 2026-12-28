import { asRecord } from "@tedix/api-contract/utils/is-record";
import type { DbClient } from "@tedix/db/client";
import { invalidateTediLearnedCapabilityBefore } from "@tedix/db/queries/cognitive/learned-capabilities";
import { recordSubjectEvalResult } from "@tedix/db/queries/harness-version/evaluations";
import {
	kernelHarnessSubjectId,
	tediSelectionSubjectId,
} from "@tedix/db/queries/harness-version/subjects";
import {
	getKernelCorrectionEvalRevision,
	listKernelEvaluationEvents,
	listKernelEvalResultsForPriorRun,
	listKernelRouteCorrectionEvents,
	listKernelRunsForCorrection,
} from "@tedix/db/queries/kernel-route-eval";
import {
	gradeKernelRoute,
	KERNEL_EVAL_LANE,
	KERNEL_EVAL_TASK_SET_ID,
	parseEvalMetadata,
	resolveDelegatedTediId,
	TEDI_SELECTION_TASK_SET_ID,
} from "./kernel-route-grade";

/** A bounded all-history scan is safe while correction traffic is sparse.
 * Exceeding the cap fails visibly instead of silently missing a correction. */
const CORRECTION_PAGE_SIZE = 100;
const MAX_CORRECTION_PAGES = 20;

/** The correction itself is immutable on a newer Home run. Preserve the first
 * grade and append an idempotent, correction-linked negative for the prior run.
 * This scans correction EVENT time, so a corrected run may be arbitrarily old.
 */
export async function persistKernelRouteCorrections(
	db: DbClient,
	orgId: string,
): Promise<void> {
	let after: { createdAt: string; id: string } | undefined;
	for (let page = 0; page < MAX_CORRECTION_PAGES; page++) {
		const corrections = await listKernelRouteCorrectionEvents(db, {
			organizationId: orgId,
			cutoff: "1970-01-01T00:00:00.000Z",
			limit: CORRECTION_PAGE_SIZE,
			after,
		});
		if (corrections.length === 0) return;
		const priorIds = corrections
			.map((event) => event.payload?.priorRunId)
			.filter((id): id is string => typeof id === "string" && id.length > 0);
		const priorRuns = new Map(
			(
				await listKernelRunsForCorrection(db, {
					organizationId: orgId,
					runIds: priorIds,
				})
			).map((run) => [run.id, run]),
		);
		for (const correction of corrections) {
			const payload = asRecord(correction.payload);
			const priorRunId =
				typeof payload?.priorRunId === "string" ? payload.priorRunId : null;
			const prior = priorRunId ? priorRuns.get(priorRunId) : null;
			// Never create an eval for a nonexistent or cross-tenant prior run.
			if (
				!prior ||
				!priorRunId ||
				!["completed", "failed", "canceled"].includes(prior.status)
			)
				continue;
			const existing = await listKernelEvalResultsForPriorRun(db, {
				organizationId: orgId,
				runId: priorRunId,
			});
			const resultId = `kser-correction:${correction.id}`;
			const selectionResultId = `tsel-correction:${correction.id}`;
			const existingRouteRevision = await getKernelCorrectionEvalRevision(db, {
				organizationId: orgId,
				id: resultId,
			});
			const existingSelectionRevision = await getKernelCorrectionEvalRevision(
				db,
				{ organizationId: orgId, id: selectionResultId },
			);
			const routeBase = existing.find(
				(row) =>
					row.id.startsWith("kser:") && !row.id.startsWith("kser-correction:"),
			);
			const selectionBase = existing.find(
				(row) =>
					row.id.startsWith("tsel:") && !row.id.startsWith("tsel-correction:"),
			);
			const runMetadata = prior.metadata as Record<string, unknown> | null;
			const body = asRecord(runMetadata?.bodyExecutionResult);
			const harnessVersionId =
				routeBase?.harnessVersionId ??
				(typeof body?.harnessVersionId === "string"
					? body.harnessVersionId
					: null);
			if (!harnessVersionId) {
				console.warn(
					"[KernelRouteEval] correction lacks original harness version",
					{ priorRunId, correctionEventId: correction.id },
				);
				continue;
			}
			const priorEvents = await listKernelEvaluationEvents(db, {
				organizationId: orgId,
				runIds: [priorRunId],
				limitPerChunk: 500,
			});
			const grade = gradeKernelRoute({
				runId: priorRunId,
				status: prior.status,
				metadata: runMetadata,
				events: [
					...priorEvents.map((event) => ({
						kind: event.kind,
						payload: asRecord(event.payload),
						runId: event.runId,
					})),
					{
						kind: "decision.recorded",
						payload: { action: "kernel.route_corrected", priorRunId },
						runId: correction.runId,
					},
				],
			});
			// Preserve every earlier failure gate (including child overclaims); only
			// the correction gate changes. The revision can never turn a fail to pass.
			const gates = {
				...(routeBase?.gates ?? grade.gates),
				notCorrected: false,
			};
			const score =
				Object.values(gates).filter(Boolean).length / Object.keys(gates).length;
			const route = asRecord(runMetadata?.kernelRoute);
			const routeKind =
				typeof route?.routeKind === "string" ? route.routeKind : null;
			const delegatedTediId =
				selectionBase?.tediId ?? resolveDelegatedTediId(runMetadata ?? {});
			const revisionMetadata = {
				runId: priorRunId,
				routeKind,
				source: "kernel-route-correction",
				correctionEventId: correction.id,
				correctionAt: correction.createdAt,
				supersedesId: routeBase?.id ?? null,
			};
			// The base may have been graded earlier in this same reflection cycle.
			// Keep the revision visibly newer while retaining the immutable event time.
			const revisionAt =
				existingRouteRevision?.createdAt ??
				existingSelectionRevision?.createdAt ??
				new Date(
					Math.max(
						Date.now(),
						Date.parse(routeBase?.createdAt ?? "1970-01-01T00:00:00.000Z") + 1,
					),
				).toISOString();
			await recordSubjectEvalResult(db, {
				id: resultId,
				subjectKind: "kernel",
				subjectId: kernelHarnessSubjectId(orgId),
				tediId: null,
				orgId,
				harnessVersionId,
				score,
				gates,
				passed: false,
				lane: KERNEL_EVAL_LANE,
				taskSetId: KERNEL_EVAL_TASK_SET_ID,
				createdAt: revisionAt,
				metadata: parseEvalMetadata(
					revisionMetadata,
					"Kernel correction eval metadata",
				),
			});
			if (routeKind === "delegate_tedi" && delegatedTediId) {
				await recordSubjectEvalResult(db, {
					id: selectionResultId,
					subjectKind: "kernel",
					subjectId: tediSelectionSubjectId(orgId),
					tediId: delegatedTediId,
					orgId,
					harnessVersionId: selectionBase?.harnessVersionId ?? harnessVersionId,
					score,
					gates,
					passed: false,
					lane: KERNEL_EVAL_LANE,
					taskSetId: TEDI_SELECTION_TASK_SET_ID,
					createdAt: revisionAt,
					metadata: parseEvalMetadata(
						{
							...revisionMetadata,
							delegatedTediId,
							supersedesId: selectionBase?.id ?? null,
						},
						"Tedi selection correction metadata",
					),
				});
				await invalidateTediLearnedCapabilityBefore(db, {
					organizationId: orgId,
					tediId: delegatedTediId,
					correctionAt: revisionAt,
				});
			}
		}
		const last = corrections[corrections.length - 1];
		if (!last) return;
		after = { createdAt: last.createdAt, id: last.id };
		if (corrections.length < CORRECTION_PAGE_SIZE) return;
	}
	// A full last page may be exactly the cap. Probe one further row before
	// declaring the bounded scan incomplete.
	const overflow = await listKernelRouteCorrectionEvents(db, {
		organizationId: orgId,
		cutoff: "1970-01-01T00:00:00.000Z",
		limit: 1,
		after,
	});
	if (overflow.length > 0) {
		throw new Error(
			"Kernel correction scan exceeded 2,000 events; increase the scan budget before grading again",
		);
	}
}
