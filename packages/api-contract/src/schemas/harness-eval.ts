import * as z from "zod";
import { JsonValueSchema } from "./common";
import { HarnessEvalRunReportSchema } from "./harness-eval-report";
import { HarnessSubjectKindSchema } from "./harness-subject";

/**
 * Minimal eval-result stub for the harness eval ledger gap
 * (docs/engineering/cognition/runtime.md). One scored evaluation of a
 * harness version. `gates` is a per-protected-metric pass map (task success,
 * grounding, cost, latency, approval burden, data exposure, …); `passed` is
 * the AND over the required gates. Promotion logic and the multi-lane eval
 * splits (search / validation / locked-test / canary) are NOT modeled here —
 * this is the leaf record the promotion gate reads.
 */
export const HarnessEvalResultSchema = z.object({
	id: z.string(),
	harnessVersionId: z.string(),
	tediId: z.string(),
	orgId: z.string(),
	/** Aggregate score (scheme-defined; higher is better unless gates say otherwise). */
	score: z.number(),
	/** Per-metric pass/fail map — protected metrics that gate promotion. */
	gates: z.record(z.string(), z.boolean()),
	/** AND over required gates. */
	passed: z.boolean(),
	/** Which eval lane produced this (search/validation/locked-test/canary). */
	lane: z.string().nullable().optional(),
	/** Task set this was scored against. */
	taskSetId: z.string().nullable().optional(),
	createdAt: z.string(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessEvalResult = z.infer<typeof HarnessEvalResultSchema>;

/**
 * Aggregate over a harness version's eval ledger — the shape the promotion gate
 * (`evalGateForCertification`) reads. Counts pass/fail, surfaces the latest
 * score, and rolls up per-lane and per-gate pass state from the LATEST eval in
 * each lane. This is a derived projection, not a stored row.
 */
export const HarnessEvalSummarySchema = z.object({
	harnessVersionId: z.string(),
	/** Total eval results recorded for this version. */
	total: z.number().int(),
	/** Count with `passed === true`. */
	passedCount: z.number().int(),
	/** Count with `passed === false`. */
	failedCount: z.number().int(),
	/** Score of the most recent eval (by createdAt), or null when none exist. */
	latestScore: z.number().nullable(),
	/** createdAt of the most recent eval, or null. */
	latestCreatedAt: z.string().nullable(),
	/** Distinct eval lanes seen across the ledger (nulls collapsed to "default"). */
	lanes: z.array(z.string()),
	/**
	 * Per-lane pass state of the LATEST eval in that lane. A lane passes iff its
	 * most recent eval `passed`. Empty when no evals exist.
	 */
	latestPassByLane: z.record(z.string(), z.boolean()),
});
export type HarnessEvalSummary = z.infer<typeof HarnessEvalSummarySchema>;

/** Canonical lane label for an eval whose `lane` is null/empty. */
export const DEFAULT_EVAL_LANE = "default";

/**
 * One execution of a task set against one harness version on one lane — the
 * grouping an eval runner produces. N
 * `HarnessEvalResult` rows roll up into one run; the run's `eligible` is the
 * gate decision over its own results. Persisted in `harness_eval_runs`.
 */
export const HarnessEvalRunSchema = z.object({
	id: z.string(),
	harnessVersionId: z.string(),
	tediId: z.string(),
	orgId: z.string(),
	/** Which lane this run scored (search/validation/locked-test/canary). */
	lane: z.string(),
	taskSetId: z.string(),
	total: z.number().int(),
	passed: z.number().int(),
	failed: z.number().int(),
	/** Mean score across the run's results. */
	meanScore: z.number(),
	/** Run-level gate: did the lane pass (no failing task)? */
	eligible: z.boolean(),
	/** Optional replayable multi-trial evidence and canonical cost/cache fold. */
	report: HarnessEvalRunReportSchema.nullable().optional(),
	createdAt: z.string(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessEvalRun = z.infer<typeof HarnessEvalRunSchema>;

/**
 * Subject-keyed eval result — mirrors `HarnessEvalResultSchema` but with
 * `subjectKind` + `subjectId` instead of `tediId NOT NULL`. `tediId` is
 * nullable (null for kernel rows). Used by `harness_subject_eval_results`.
 */
export const HarnessSubjectEvalResultSchema = z.object({
	id: z.string(),
	subjectKind: HarnessSubjectKindSchema,
	subjectId: z.string(),
	tediId: z.string().nullable().optional(),
	orgId: z.string().optional(),
	harnessVersionId: z.string(),
	score: z.number(),
	gates: z.record(z.string(), z.boolean()),
	passed: z.boolean(),
	lane: z.string().nullable().optional(),
	taskSetId: z.string().nullable().optional(),
	createdAt: z.string(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessSubjectEvalResult = z.infer<
	typeof HarnessSubjectEvalResultSchema
>;

/**
 * Subject-keyed eval run — mirrors `HarnessEvalRunSchema` with the same
 * substitutions as `HarnessSubjectEvalResultSchema`.
 */
export const HarnessSubjectEvalRunSchema = z.object({
	id: z.string(),
	subjectKind: HarnessSubjectKindSchema,
	subjectId: z.string(),
	tediId: z.string().nullable().optional(),
	orgId: z.string().optional(),
	harnessVersionId: z.string(),
	lane: z.string(),
	taskSetId: z.string(),
	total: z.number().int(),
	passed: z.number().int(),
	failed: z.number().int(),
	meanScore: z.number(),
	eligible: z.boolean(),
	report: HarnessEvalRunReportSchema.nullable().optional(),
	createdAt: z.string(),
	metadata: z.record(z.string(), JsonValueSchema).optional(),
});
export type HarnessSubjectEvalRun = z.infer<typeof HarnessSubjectEvalRunSchema>;

export const EXAMPLE_HARNESS_EVAL_RESULT: HarnessEvalResult =
	HarnessEvalResultSchema.parse({
		id: "her_01",
		harnessVersionId: "hv_01",
		tediId: "tedi_cto",
		orgId: "org_example",
		score: 0.87,
		gates: {
			task_success: true,
			grounding: true,
			cost: true,
			latency: true,
			approval_burden: true,
			data_exposure: true,
		},
		passed: true,
		lane: "validation",
		taskSetId: "taskset_support_v1",
		createdAt: "2026-05-31T00:01:00.000Z",
	});
