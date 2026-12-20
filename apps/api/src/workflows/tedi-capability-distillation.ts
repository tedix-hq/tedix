import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type DbClient } from "@tedix/db/client";
import {
	getTediLearnedCapabilities,
	upsertTediLearnedCapability,
} from "@tedix/db/queries/cognitive/learned-capabilities";
import { listTediSelectionCapabilityEvidence } from "@tedix/db/queries/harness-version/subjects";
import { listKernelRuntimeRunObjectiveSourcesByIds } from "@tedix/db/queries/kernel-run-reads";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { runDistillModel } from "../services/lesson-distiller";
import { organizationModelEnv } from "../services/unrouted-model-egress";
import {
	buildCapabilityDistillationPrompt,
	buildCapabilityEvidenceLines,
	CAPABILITY_DISTILL_LOOKBACK_DAYS,
	CAPABILITY_DISTILL_MIN_EVIDENCE,
	CAPABILITY_DISTILL_SYSTEM_PROMPT,
	extractDelegationObjective,
	groupCapabilityEvidence,
	sanitizeLearnedDescription,
	shouldDistillTediCapability,
} from "./tedi-capability-distillation-evidence";

// ============================================================================
// Capability flywheel (Step 10b) — bounds
//
// Capability-routing loop: the graded delegation outcomes that
// Step 10 persists (`tsel:` rows in harness_subject_eval_results) are distilled
// per tedi into a short evidence-learned capability description, stored via
// `upsertTediLearnedCapability` (a `knowledge_entries` row `tcap:{tediId}`)
// and read back into the kernel's capability cards so past outcomes bias
// future routing. Every bound below exists to keep the step's D1 subrequests
// and LLM tokens small on the 8-hourly reflection cadence.
// ============================================================================

/** Max tedis distilled per workflow run — bounds LLM calls per cycle. */
const CAPABILITY_DISTILL_MAX_TEDIS_PER_RUN = 8;

/** Cap on tedi-selection eval rows read per cycle (matches the priors read cap). */
const CAPABILITY_DISTILL_READ_CAP = 400;

/** D1 caps bound params per query (~100) — chunk run-id reads below it. */
const CAPABILITY_DISTILL_QUERY_CHUNK = 80;

/** Bounded wall-clock budget for each distillation LLM round trip. */
const CAPABILITY_DISTILL_TIMEOUT_MS = 20_000;
const CAPABILITY_DISTILL_SURFACE = "capability-distill";

/**
 * Distill one evidence-learned capability description per qualifying tedi
 * (capability flywheel — Step 10b). Bounded pipeline:
 *
 *   1. ONE indexed read of the last 30 days of tedi-selection eval rows
 *      (`tsel:` ids, subjectId `tedi-selection:{orgId}`), newest-first,
 *      capped at CAPABILITY_DISTILL_READ_CAP.
 *   2. Pure per-tedi grouping (`groupCapabilityEvidence`); only tedis with
 *      >= CAPABILITY_DISTILL_MIN_EVIDENCE graded outcomes qualify — under
 *      the threshold nothing is written.
 *   3. Refresh gate (`shouldDistillTediCapability`): a profile updated in
 *      the last CAPABILITY_DISTILL_REFRESH_HOURS is skipped, making the
 *      step idempotent per night on the 8-hourly cron.
 *   4. Objectives for the sampled runs read back from kernel_runtime_runs
 *      (chunked at CAPABILITY_DISTILL_QUERY_CHUNK bound params).
 *   5. One small LLM call per tedi (<= CAPABILITY_DISTILL_MAX_TEDIS_PER_RUN
 *      per cycle; input capped at CAPABILITY_DISTILL_EVIDENCE_ROW_CAP rows,
 *      objectives truncated to CAPABILITY_DISTILL_OBJECTIVE_CHARS chars)
 *      on the platform's distiller model, then an idempotent upsert of the
 *      `tcap:{tediId}` knowledge_entries row. This is platform maintenance,
 *      so it is not billed to the tenant (like the lesson distiller).
 *
 * Per-tedi failures are logged and skipped; the caller wraps the whole
 * method fail-soft, so this can never fail the reflection workflow.
 */
export async function distillTediCapabilities(
	env: CloudflareEnv,
	db: DbClient,
	organizationId: string,
): Promise<{ written: number; trace: string }> {
	const cutoff = new Date(
		Date.now() - CAPABILITY_DISTILL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
	).toISOString();

	const evalRows = await listTediSelectionCapabilityEvidence(db, {
		organizationId,
		createdSince: cutoff,
		limit: CAPABILITY_DISTILL_READ_CAP,
	});

	const grouped = groupCapabilityEvidence(
		evalRows.map((row) => ({
			tediId: row.tediId,
			passed: row.passed,
			metadata: (row.metadata as Record<string, unknown> | null) ?? null,
		})),
	);
	const qualifying = [...grouped.values()].filter(
		(evidence) => evidence.total >= CAPABILITY_DISTILL_MIN_EVIDENCE,
	);
	const traceBase = `rows=${evalRows.length} grouped=${grouped.size} qualifying=${qualifying.length}`;
	if (qualifying.length === 0) return { written: 0, trace: traceBase };

	// Refresh gate: read the existing profiles ONCE (chunked PK read) and
	// keep only the stale ones, capped per cycle.
	const existing = await getTediLearnedCapabilities(
		db,
		organizationId,
		qualifying.map((evidence) => evidence.tediId),
	);
	const nowMs = Date.now();
	const due = qualifying
		.filter((evidence) =>
			shouldDistillTediCapability({
				total: evidence.total,
				existingUpdatedAt: existing.get(evidence.tediId)?.updatedAt ?? null,
				nowMs,
			}),
		)
		.slice(0, CAPABILITY_DISTILL_MAX_TEDIS_PER_RUN);
	if (due.length === 0) {
		return { written: 0, trace: `${traceBase} due=0 (profiles fresh)` };
	}

	// Display names for the prompt (<= MAX_TEDIS ids — one bounded read).
	const tediRows = await listTediDisplayNamesByIds(db, {
		organizationId,
		ids: due.map((evidence) => evidence.tediId),
	});
	const nameById = new Map(
		tediRows.map((t) => [t.id, t.displayName || t.name || t.slug]),
	);

	// Objectives for the sampled runs, chunked (<= 8 tedis × 20 runs).
	const runIds = [
		...new Set(
			due.flatMap((evidence) =>
				evidence.samples
					.map((sample) => sample.runId)
					.filter((id): id is string => Boolean(id)),
			),
		),
	];
	const objectiveByRunId = new Map<string, string>();
	for (let i = 0; i < runIds.length; i += CAPABILITY_DISTILL_QUERY_CHUNK) {
		const batch = runIds.slice(i, i + CAPABILITY_DISTILL_QUERY_CHUNK);
		const runs = await listKernelRuntimeRunObjectiveSourcesByIds(db, {
			organizationId,
			ids: batch,
		});
		for (const run of runs) {
			const objective =
				extractDelegationObjective(
					run.metadata as Record<string, unknown> | null,
				) ??
				(typeof run.preview === "string" && run.preview.trim()
					? run.preview.trim()
					: null);
			if (objective) objectiveByRunId.set(run.id, objective);
		}
	}

	let written = 0;
	const perTediErrors: string[] = [];
	for (const evidence of due) {
		try {
			const lines = buildCapabilityEvidenceLines(
				evidence.samples.map((sample) => ({
					objective: sample.runId
						? (objectiveByRunId.get(sample.runId) ?? null)
						: null,
					passed: sample.passed,
				})),
			);
			// No resolvable objectives → nothing meaningful to summarize.
			if (lines.length === 0) continue;

			const raw = await runDistillModel(
				organizationModelEnv(env, db, organizationId, {
					billWorkersAiSurface: CAPABILITY_DISTILL_SURFACE,
				}),
				buildCapabilityDistillationPrompt({
					tediName: nameById.get(evidence.tediId) ?? evidence.tediId,
					passed: evidence.passed,
					total: evidence.total,
					lines,
				}),
				{
					system: CAPABILITY_DISTILL_SYSTEM_PROMPT,
					maxTokens: 512,
					timeoutMs: CAPABILITY_DISTILL_TIMEOUT_MS,
					surface: CAPABILITY_DISTILL_SURFACE,
				},
			);
			const description = sanitizeLearnedDescription(raw);
			if (!description) continue;

			await upsertTediLearnedCapability(db, {
				organizationId,
				tediId: evidence.tediId,
				learnedDescription: description,
				evidenceCount: evidence.total,
				successRate: evidence.total > 0 ? evidence.passed / evidence.total : 0,
			});
			written++;
		} catch (e) {
			console.warn(
				`[CapabilityFlywheel] distill failed for tedi ${evidence.tediId}`,
				{ exception: safeExceptionTopology(e) },
			);
			const message = e instanceof Error ? e.message : String(e);
			perTediErrors.push(
				`${evidence.tediId.slice(0, 8)}:${message.slice(0, 120)}`,
			);
			// Subrequest budget exhausted: every remaining LLM call in this
			// invocation will fail identically — stop burning attempts.
			if (message.includes("Too many subrequests")) break;
		}
	}
	return {
		written,
		trace: `${traceBase} due=${due.length} written=${written}${perTediErrors.length > 0 ? ` errors=[${perTediErrors.join("; ")}]` : ""}`,
	};
}
