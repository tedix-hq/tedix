/**
 * Kernel Route Evaluation — batch persistence pass.
 *
 * `gradeRecentKernelRoutes` reads settled kernel_runtime_runs for an org in a
 * lookback window, grades each via `gradeKernelRoute` (kernel-route-grade.ts),
 * and persists ONE `harness_subject_eval_result` per run via
 * `recordSubjectEvalResult`, then writes a single `harness_subject_eval_run`
 * summary row. Idempotent: the deterministic id `kser:{harnessVersionId}:{runId}`
 * prevents double-inserts. Corrections are handled by
 * kernel-route-corrections.ts.
 *
 * Forbidden:
 * - No online route mutation — output only goes to the eval ledger.
 * - No per-turn self-modification — this runs post-hoc, off the hot path.
 */

import { asRecord } from "@tedix/api-contract/utils/is-record";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import {
	recordSubjectEvalResult,
	recordSubjectEvalRun,
} from "@tedix/db/queries/harness-version/evaluations";
import {
	kernelHarnessSubjectId,
	tediSelectionSubjectId,
} from "@tedix/db/queries/harness-version/subjects";
import {
	listChildTurnEvidenceEvents,
	listCorrectedKernelRunIds,
	listExistingKernelEvalResultIds,
	listKernelEvaluationEvents,
	listSettledKernelRunsForEvaluation,
} from "@tedix/db/queries/kernel-route-eval";
import type { ChildToolCall, ChildTurnEvidence } from "./claim-vs-evidence";
import { ensureActiveKernelHarnessVersion } from "./harness-persistence";
import { persistKernelRouteCorrections } from "./kernel-route-corrections";
import {
	gradeKernelRoute,
	KERNEL_EVAL_LANE,
	KERNEL_EVAL_TASK_SET_ID,
	parseEvalMetadata,
	recoverContractSuccessCriteria,
	resolveDelegatedTediId,
	routerVersionFromMetadata,
	TEDI_SELECTION_TASK_SET_ID,
} from "./kernel-route-grade";

/** Default lookback window when not specified (matches reflection cron cadence). */
const DEFAULT_LOOKBACK_HOURS = 9;

/** Cap on runs graded per cycle to bound D1 reads. */
const MAX_RUNS_PER_CYCLE = 200;

// ─── Batch Grader + Persistence ──────────────────────────────────────────────

export interface GradeRecentKernelRoutesOptions {
	orgId: string;
	/** Hours to look back for settled runs (default: 9). */
	lookbackHours?: number;
	/** Post-hoc typed judgment over immutable child answer and work-order criteria. */
	assessAnswerCriteria?: (input: {
		runId: string;
		criteria: string[];
		childEvidence: ChildTurnEvidence;
	}) => Promise<boolean | null>;
}

export interface GradeRecentKernelRoutesResult {
	runsGraded: number;
	runsPassed: number;
	runsFailed: number;
	runsSkipped: number;
	meanScore: number;
	harnessVersionId: string | null;
}

/**
 * Read settled kernel_runtime_runs in the lookback window for the org, grade
 * each via `gradeKernelRoute`, persist one `harness_subject_eval_result` per
 * run, and write one `harness_subject_eval_run` summary row.
 *
 * Idempotent: the stable id `kser:{harnessVersionId}:{runId}` prevents
 * double-insertion (conflict-do-nothing on the PK). Re-runs skip runs that
 * already have an eval result by checking for existing result ids.
 *
 * DOES NOT mutate routing logic. DOES NOT modify kernel_runtime_runs or events.
 * Post-hoc persistence only.
 */
export async function gradeRecentKernelRoutes(
	db: DbClient,
	options: GradeRecentKernelRoutesOptions,
): Promise<GradeRecentKernelRoutesResult> {
	const { orgId, lookbackHours = DEFAULT_LOOKBACK_HOURS } = options;
	const cutoff = new Date(
		Date.now() - lookbackHours * 60 * 60 * 1000,
	).toISOString();
	const subjectId = kernelHarnessSubjectId(orgId);

	// 1. Fetch settled kernel runs in the window — terminal statuses only.
	const settledRuns = await listSettledKernelRunsForEvaluation(db, {
		organizationId: orgId,
		cutoff,
		limit: MAX_RUNS_PER_CYCLE,
	});

	if (settledRuns.length === 0) {
		await persistKernelRouteCorrections(db, orgId);
		return {
			runsGraded: 0,
			runsPassed: 0,
			runsFailed: 0,
			runsSkipped: 0,
			meanScore: 0,
			harnessVersionId: null,
		};
	}

	// 2. Resolve (or create) the active kernel harness version for this org.
	//    We use the most common routerVersion in the run batch for the components stamp.
	const routerVersionCounts = new Map<string, number>();
	for (const run of settledRuns) {
		const rv = routerVersionFromMetadata(
			run.metadata as Record<string, unknown> | null,
		);
		if (rv) routerVersionCounts.set(rv, (routerVersionCounts.get(rv) ?? 0) + 1);
	}
	const dominantRouterVersion = [...routerVersionCounts.entries()].sort(
		(a, b) => b[1] - a[1],
	)[0]?.[0];

	const { version: harnessVersion } = await ensureActiveKernelHarnessVersion(
		db,
		{
			orgId,
			components: dominantRouterVersion
				? { attention_router: dominantRouterVersion }
				: {},
			reason: "kernel route eval cycle",
			metadata: { source: "kernel-route-eval", surface: "memory-reflection" },
		},
	);
	const harnessVersionId = harnessVersion.id;
	const resultIdForRun = (runId: string) => `kser:${harnessVersionId}:${runId}`;

	// 3. Collect run ids that already have eval results (idempotency skip).
	const runIds = settledRuns.map((r) => r.id);
	const correctedRunIds = new Set(
		await listCorrectedKernelRunIds(db, {
			organizationId: orgId,
			runIds,
		}),
	);

	const existingRows = await listExistingKernelEvalResultIds(db, {
		organizationId: orgId,
		subjectId,
		harnessVersionId,
		resultIds: runIds.map(resultIdForRun),
	});

	const existingResultIds = new Set(existingRows.map((r) => r.id));

	// 4. Fetch events for the settled runs, CHUNKED. D1 caps bound parameters per
	//    query (~100); runIds can be up to MAX_RUNS_PER_CYCLE (200), so a single
	//    inArray would throw "too many SQL variables" and abort the whole pass.
	const EVENT_QUERY_CHUNK = 80;
	const allEvents: Array<{
		runId: string | null;
		kind: string;
		payload: unknown;
	}> = [];
	for (let i = 0; i < runIds.length; i += EVENT_QUERY_CHUNK) {
		const batch = runIds.slice(i, i + EVENT_QUERY_CHUNK);
		const evs = await listKernelEvaluationEvents(db, {
			organizationId: orgId,
			runIds: batch,
		});
		for (const e of evs) allEvents.push(e);
	}

	// Group events by runId for O(1) lookup.
	const eventsByRunId = new Map<
		string,
		Array<{
			kind: string;
			payload: Record<string, unknown> | null;
			runId: string | null;
		}>
	>();
	for (const ev of allEvents) {
		if (!ev.runId) continue;
		const list = eventsByRunId.get(ev.runId) ?? [];
		list.push({
			kind: ev.kind,
			payload: (ev.payload as Record<string, unknown> | null) ?? null,
			runId: ev.runId,
		});
		eventsByRunId.set(ev.runId, list);
	}

	// 4b. Fetch delegated-child evidence (final assistant message + tool calls
	//     from the child's tedi_runtime_events) for the claimVsEvidence gate.
	//     Same chunking discipline as the kernel-event fetch. FAIL-SOFT: any
	//     read error yields an empty map, so grading proceeds exactly as before
	//     (the gate is only added when evidence is present).
	const childRunIds = [
		...new Set(
			settledRuns
				.filter((run) => run.delegatedTediId && run.childRunId)
				.map((run) => run.childRunId as string),
		),
	];
	const childEvidenceByRunId = await fetchChildTurnEvidence(
		db,
		orgId,
		childRunIds,
	);

	// 5. Grade each run and persist.
	let runsGraded = 0;
	let runsPassed = 0;
	let runsFailed = 0;
	let runsSkipped = 0;
	let scoreSum = 0;
	const createdAt = new Date().toISOString();

	for (const run of settledRuns) {
		const resultId = resultIdForRun(run.id);
		if (correctedRunIds.has(run.id)) {
			// A prior correction is already authoritative. Avoid a newer positive
			// base row that could outlive the correction in bounded readers.
			runsSkipped++;
			continue;
		}

		// Skip already-graded runs.
		if (existingResultIds.has(resultId)) {
			runsSkipped++;
			continue;
		}

		// A settled run without a route is a failed routing outcome, not missing
		// evaluation data. gradeKernelRoute records routeProduced=false for it.
		const runMetadata = run.metadata as Record<string, unknown> | null;
		const route = asRecord(runMetadata?.kernelRoute);

		try {
			const events = eventsByRunId.get(run.id) ?? [];
			const childEvidence = run.childRunId
				? (childEvidenceByRunId.get(run.childRunId) ?? null)
				: null;
			const grade = gradeKernelRoute({
				runId: run.id,
				status: run.status,
				metadata: runMetadata,
				events,
				childEvidence,
			});
			// The pure route score and historical criteriaMet signal remain stable.
			// A separate semantic answer-coverage signal is evaluated only when the
			// child completed, a contract exists, and immutable answer/tool events
			// were recovered. The checker cannot grant authority or prove tool output.
			if (
				options.assessAnswerCriteria &&
				grade.contract?.criteriaMet === true &&
				childEvidence
			) {
				let answerCriteriaMet: boolean | null = null;
				try {
					answerCriteriaMet = await options.assessAnswerCriteria({
						runId: run.id,
						criteria: recoverContractSuccessCriteria(runMetadata ?? {}),
						childEvidence,
					});
				} catch {
					// Paid-admission/provider failure is uncertainty, not success.
				}
				grade.contract.answerCriteriaMet = answerCriteriaMet;
			}

			const routeKind =
				typeof route?.routeKind === "string" ? route.routeKind : null;
			const routerVersion = routerVersionFromMetadata(runMetadata);

			await recordSubjectEvalResult(db, {
				id: resultId,
				subjectKind: "kernel",
				subjectId,
				tediId: null,
				orgId,
				harnessVersionId,
				score: grade.score,
				gates: grade.gates,
				passed: grade.passed,
				lane: KERNEL_EVAL_LANE,
				taskSetId: KERNEL_EVAL_TASK_SET_ID,
				createdAt,
				metadata: parseEvalMetadata(
					{
						runId: run.id,
						routeKind,
						routerVersion: routerVersion ?? null,
						source: "kernel-route-eval",
						...(grade.claimVsEvidence
							? { claimVsEvidence: grade.claimVsEvidence }
							: {}),
						...(grade.contract ? { contract: grade.contract } : {}),
						...(grade.delegationFailure
							? { delegationFailure: grade.delegationFailure }
							: {}),
					},
					"Kernel route eval metadata",
				),
			});

			runsGraded++;
			if (grade.passed) {
				runsPassed++;
			} else {
				runsFailed++;
			}
			scoreSum += grade.score;

			// ── SECOND write: per-TEDI delegation-selection eval (delegate_tedi
			// only). Closes the "was THIS tedi the right pick?" loop. Reuses the
			// SAME route grade (no second model/grader call) and keys the result
			// under a distinct subjectId prefix + the delegated tedi's id, so
			// `summarizeTediSelectionPriors` can later bias the roster the planner
			// reads. Idempotent via the stable `tsel:` id (conflict-do-nothing on
			// PK). Skipped for non-delegation runs and runs with no resolvable
			// single target (e.g. plan-only multi-tedi delegations).
			if (routeKind === "delegate_tedi") {
				const delegatedTediId = resolveDelegatedTediId(runMetadata);
				if (delegatedTediId) {
					await recordSubjectEvalResult(db, {
						id: `tsel:${harnessVersionId}:${run.id}`,
						subjectKind: "kernel",
						subjectId: tediSelectionSubjectId(orgId),
						tediId: delegatedTediId,
						orgId,
						harnessVersionId,
						score: grade.score,
						gates: grade.gates,
						passed: grade.passed,
						lane: KERNEL_EVAL_LANE,
						taskSetId: TEDI_SELECTION_TASK_SET_ID,
						createdAt,
						metadata: parseEvalMetadata(
							{
								runId: run.id,
								delegatedTediId,
								routeKind: "delegate_tedi",
								source: "kernel-tedi-selection",
								...(grade.claimVsEvidence
									? { claimVsEvidence: grade.claimVsEvidence }
									: {}),
								...(grade.contract ? { contract: grade.contract } : {}),
								...(grade.delegationFailure
									? { delegationFailure: grade.delegationFailure }
									: {}),
							},
							"Tedi selection eval metadata",
						),
					});
				}
			}
		} catch (err) {
			console.error(`[KernelRouteEval] failed to grade/persist run ${run.id}`, {
				exception: safeExceptionTopology(err),
			});
			runsSkipped++;
		}
	}

	// 6. Write one summary eval run row for this cycle.
	const total = runsGraded;
	const meanScore = total > 0 ? scoreSum / total : 0;
	const runSummaryId = `kser-run:${harnessVersionId}:${createdAt}`;

	if (total > 0) {
		const recorded = await recordSubjectEvalRun(db, {
			id: runSummaryId,
			subjectKind: "kernel",
			subjectId,
			tediId: null,
			orgId,
			harnessVersionId,
			lane: KERNEL_EVAL_LANE,
			taskSetId: KERNEL_EVAL_TASK_SET_ID,
			total,
			passed: runsPassed,
			failed: runsFailed,
			meanScore,
			eligible: runsFailed === 0 && total > 0,
			createdAt,
			metadata: {
				source: "kernel-route-eval",
				skipped: runsSkipped,
			},
		});
		if (!recorded)
			throw new Error(
				`Kernel route eval run ${runSummaryId} conflicts with its persisted immutable payload`,
			);
	}
	await persistKernelRouteCorrections(db, orgId);

	return {
		runsGraded,
		runsPassed,
		runsFailed,
		runsSkipped,
		meanScore,
		harnessVersionId,
	};
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Fetch the delegated-child evidence for the claimVsEvidence gate: per child
 * run id, the newest assistant `message.completed` content plus every
 * `tool.started` call (name + Code Mode snippet argument when present) from
 * `tedi_runtime_events`. Chunked like the kernel-event fetch (D1 ~100-param
 * cap). FAIL-SOFT: any error returns the partial/empty map — the gate simply
 * doesn't run for the affected runs.
 */
async function fetchChildTurnEvidence(
	db: DbClient,
	orgId: string,
	childRunIds: string[],
): Promise<Map<string, ChildTurnEvidence>> {
	const evidence = new Map<string, ChildTurnEvidence>();
	if (childRunIds.length === 0) return evidence;
	const CHUNK = 80;
	try {
		for (let i = 0; i < childRunIds.length; i += CHUNK) {
			const batch = childRunIds.slice(i, i + CHUNK);
			const rows = await listChildTurnEvidenceEvents(db, {
				organizationId: orgId,
				runIds: batch,
			});
			// Newest-first per run so the FIRST assistant message.completed we see
			// is the final one.
			rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
			for (const row of rows) {
				if (!row.runId) continue;
				const entry = evidence.get(row.runId) ?? {
					finalAssistantMessage: null,
					toolCalls: [] as ChildToolCall[],
				};
				const payload = (row.payload ?? null) as Record<string, unknown> | null;
				if (row.kind === "message.completed") {
					const role = payload?.role;
					const content =
						typeof payload?.content === "string" ? payload.content.trim() : "";
					if (
						entry.finalAssistantMessage === null &&
						(role === undefined || role === "assistant") &&
						content
					) {
						entry.finalAssistantMessage = content;
					}
				} else if (row.kind === "tool.started") {
					const name = typeof payload?.name === "string" ? payload.name : "";
					if (name) {
						const args = payload?.arguments;
						const code =
							args && typeof args === "object" && !Array.isArray(args)
								? (args as Record<string, unknown>).code
								: undefined;
						entry.toolCalls.push({
							name,
							...(typeof code === "string" ? { codeArgument: code } : {}),
						});
					}
				}
				evidence.set(row.runId, entry);
			}
		}
	} catch (err) {
		console.warn(
			"[KernelRouteEval] child-evidence fetch failed (claimVsEvidence gate skipped)",
			{ exception: safeExceptionTopology(err) },
		);
	}
	return evidence;
}
