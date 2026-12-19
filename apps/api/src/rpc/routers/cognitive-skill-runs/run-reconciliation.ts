import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { type SkillRun } from "@tedix/db/schema/cognitive";
import { setSkillRunCostSummary } from "@tedix/db/queries/skill-runs/lifecycle";
import { getWorkItemBySourceIntentId } from "@tedix/db/queries/work-items/work-item-reads";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import {
	isPendingSkillWorkflowAdmission,
	kernelRunStatusToSubmissionOutcome,
	recordTediSubmissionStarted,
	restartTediSubmissionAttempt,
	settleTediSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { callSkillRuntime } from "../../../services/skill-runtime-client";
import { parseSkillWorkflowRecords } from "../../../services/skill-workflow-inspection";
import { computeSkillRunCostSummary } from "../../../services/skill-workflow-metrics";
import { episodeTraceId } from "../../episode-trace";
import type { BaseContext } from "../../orpc";
import { insertRuntimeEvent } from "../cognitive-runtime/events-policy";
import {
	resolveSkillRunArtifacts,
	type SkillRuntimeStatusResponse,
} from "./shared";

/**
 * Best-effort per-run cost/effort capture at the first terminal observation.
 * Rolls the run's durable step evidence into `skill_runs.cost_summary` the
 * first time a `completed`/`failed` run is reconciled with a null summary.
 * The DB write is guarded on `cost_summary IS NULL`, so concurrent observers
 * are idempotent and the first persisted rollup wins. Fail-soft by contract:
 * a compute or write failure must never block reconciliation.
 */
async function captureSkillRunCostSummary(
	context: BaseContext,
	orgId: string,
	run: SkillRun,
): Promise<SkillRun> {
	if (
		run.workflowRetiredAt ||
		run.error === "REVOKED" ||
		run.error?.startsWith("REVOKED:")
	) {
		return run;
	}
	if (run.costSummary != null) return run;
	if (run.status !== "completed" && run.status !== "failed") return run;
	try {
		const { resolved, truncated } = await resolveSkillRunArtifacts(
			context,
			run.id,
			false,
			true, // operational step/timeline evidence only
		);
		if (truncated) {
			console.warn(
				`[skills.costSummary] run ${run.id} exceeds the bounded evidence scan; leaving cost_summary null instead of persisting a partial first-write rollup`,
			);
			return run;
		}
		const parsed = parseSkillWorkflowRecords(resolved, {
			includeContent: false,
		});
		const summary = computeSkillRunCostSummary({
			steps: parsed.steps,
			toolCalls: parsed.toolCalls,
			executionEpoch: run.executionEpoch ?? 0,
			startedAt: run.startedAt,
			completedAt: run.completedAt,
		});
		const persisted = await setSkillRunCostSummary(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
			run.executionEpoch ?? 0,
			summary,
		);
		if (persisted) return { ...run, costSummary: summary };
		// Another observer won the first-write race — surface its rollup.
		const refreshed = await getSkillRun(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
		);
		return (refreshed ?? run) as SkillRun;
	} catch (error) {
		console.warn(`[skills.costSummary] capture failed for ${run.id}`, {
			exception: safeExceptionTopology(error),
		});
		return run;
	}
}

/** Provenance/metadata source tag for skill-run failure alert work items. */
const SKILL_RUN_FAILED_ALERT_SOURCE = "skills.reconcile.skillRunFailed";

/**
 * Conformance fixtures whose runs deliberately exercise failure paths (their
 * failures are expected test outcomes). Alerting on them would mint a false
 * high-severity work item per run, so their failed runs never mint one. Add other fail-on-purpose
 * fixtures here.
 */
const SKILL_RUN_ALERT_FIXTURE_SLUGS = new Set<string>([
	"workflow-kitchen-sink",
]);

/**
 * Collapse an error preview to a stable CLASS token so repeated same-error
 * failures of one skill dedup onto a single work item (vs one row per unique
 * message). Prefers a `*Error` type name; else the first alpha token.
 */
function skillRunErrorClass(errorPreview: string | null): string {
	if (!errorPreview) return "unknown";
	// A deliberate refusal is signalled by the error TYPE the skill runtime
	// throws for a permanent input/policy failure (`NonRetryableError`), never
	// by prose: "connect ECONNREFUSED ... connection refused" is a crash.
	if (/\bNonRetryableError\b/.test(errorPreview)) return "refusal";
	const typeName = errorPreview.match(/\b([A-Za-z]+Error)\b/)?.[1];
	if (typeName) return typeName.toLowerCase();
	const token = errorPreview
		.toLowerCase()
		.replace(/[^a-z]+/g, " ")
		.trim()
		.split(" ")[0];
	return (token || "unknown").slice(0, 40);
}

/**
 * Human-visible alert for an unattended skill-run failure (e.g. a cron
 * dispatch that failed at 3am): mint ONE work item per (skill, error-class).
 *
 * Why a work item and not another surface: Tedix OS's Activity rail is driven by
 * kernel runs and `kernel_runtime_events` — tedi runtime events such as the
 * `skill.failed` emit below are never projected into it, so the event alone is
 * invisible to humans. Work items are already human-visible with ZERO new UI:
 * Tedix OS's org-scoped board bucket `/board/work-items` lists the newest org work
 * items consumed by the browser workspace, and they
 * are actionable and attributable to the run's tedi.
 *
 * Idempotency/no-spam: the sourceIntentId is deterministic per
 * skill, and
 * `uniq_work_items_org_source_intent` makes (orgId, sourceIntentId) unique.
 * `createWorkItem` is a plain insert, so an existing item is reused as-is (its
 * status and an operator's triage survive; a resolved item is never reopened)
 * and a racing insert that loses on the unique index is treated as reuse.
 *
 * Fail-soft: runs inside waitUntil with a catch at the call site — alerting
 * must never break reconciliation.
 */
async function createSkillRunFailedWorkItem(
	context: BaseContext,
	input: {
		orgId: string;
		run: SkillRun;
		errorPreview: string | null;
		observedAt: string;
	},
): Promise<void> {
	// Conformance fixtures fail on purpose — never alert on them.
	if (
		input.run.skillSlug &&
		SKILL_RUN_ALERT_FIXTURE_SLUGS.has(input.run.skillSlug)
	) {
		return;
	}

	// Dedup key is per skill, not per run or error class: a skill that fails on a
	// cron cadence (or with shifting error text) would otherwise mint many
	// high-severity items. The latest error class lives in metadata.
	// All failures of one skill converge on ONE row; reuse it when it exists.
	const errorClass = skillRunErrorClass(input.errorPreview);
	const sourceIntentId = `skill-run-failed:${input.run.skillId}`;

	// Tedix OS is tenant-origin addressed while reconcile scope only has the org
	// UUID. Fail-soft on the slug lookup — the alert remains useful without the
	// deep link.
	let runUrl: string | null = null;
	try {
		const organization = await getOrganizationById(context.db, input.orgId);
		if (organization?.slug) {
			const osOrigin = buildSurfaceUrl("os", organization.slug, {
				platformDomain: platformDomain(context.env),
			});
			if (osOrigin) {
				runUrl = `${osOrigin.replace(/\/+$/, "")}/activity/runs/${input.run.id}`;
			}
		}
	} catch {
		// Keep runUrl null.
	}

	const skillLabel = input.run.skillSlug ?? input.run.skillId;
	const provenance = {
		source: SKILL_RUN_FAILED_ALERT_SOURCE,
		skillRunId: input.run.id,
		skillId: input.run.skillId,
		skillSlug: input.run.skillSlug ?? null,
		workflowInstanceId: input.run.workflowInstanceId ?? null,
	};
	const existing = await getWorkItemBySourceIntentId(context.db, {
		orgId: input.orgId,
		sourceIntentId,
	});
	if (existing) return;
	try {
		await createWorkItem(context.db, {
			id: crypto.randomUUID(),
			orgId: input.orgId,
			title: `Skill run failed: ${skillLabel}`,
			description: [
				`Skill workflow run ${input.run.id} failed unattended.`,
				...(input.errorPreview ? [`Error: ${input.errorPreview}`] : []),
				...(runUrl ? [`Run: ${runUrl}`] : []),
			].join("\n"),
			workKind: "incident",
			priority: "high",
			accountableOwnerType: input.run.tediId ? "tedi" : "system",
			accountableOwnerId: input.run.tediId ?? "skills",
			...workItemPurposeFor({
				workClass: "incident",
				now: new Date(input.observedAt),
			}),
			sourceIntentId,
			provenance,
			metadata: {
				...provenance,
				errorClass,
				errorPreview: input.errorPreview,
				// Refreshed each recurrence via the createWorkItem json_patch merge, so
				// the single row always reflects the latest failing run.
				lastRunId: input.run.id,
				lastFailedAt: input.observedAt,
				...(runUrl ? { runUrl } : {}),
			},
			createdAt: input.observedAt,
		});
	} catch (error) {
		// A racing reconcile inserted the same source intent first: reuse it.
		if (!isUniqueConstraintError(error)) throw error;
	}
}

/**
 * Reconcile one skill run's D1 row (and its tedi-submission ledger) against the
 * live Cloudflare Workflows engine state. This is the single reconcile core:
 * `runWorkflowStatus` runs it on every read, and `runWorkflowHistory` runs it
 * bounded over non-terminal rows so run lists never keep showing a stale
 * "running" for runs nobody individually inspected (e.g. unattended cron
 * dispatches). Fail-soft: an engine/read failure returns the original row with
 * engine null.
 */
export async function reconcileSkillRunWithEngine(
	context: BaseContext,
	orgId: string,
	run: SkillRun,
	logPrefix = "skills.runWorkflowStatus",
): Promise<{ run: SkillRun; engine: Record<string, unknown> | null }> {
	if (
		run.workflowRetiredAt ||
		run.error === "REVOKED" ||
		run.error?.startsWith("REVOKED:")
	) {
		return { run, engine: null };
	}
	const existingOutcome =
		run.restartRequestedAt || isPendingSkillWorkflowAdmission(run)
			? null
			: kernelRunStatusToSubmissionOutcome(run.status);
	if (existingOutcome) {
		await settleTediSubmission(context.db, {
			runId: run.id,
			organizationId: orgId,
			outcome: existingOutcome,
			error: run.status === "failed" ? run.error : null,
			expectedWorkflowExecutionEpoch: run.executionEpoch ?? 0,
		});
	}

	try {
		const remote = await callSkillRuntime<SkillRuntimeStatusResponse>(
			context,
			"/status",
			{ workflowInstanceId: run.workflowInstanceId, runId: run.id },
		);
		if (remote.restartId && remote.executionEpoch != null) {
			await restartTediSubmissionAttempt(context.db, {
				runId: run.id,
				organizationId: orgId,
				tediId: run.tediId,
				restartId: remote.restartId,
				executionEpoch: remote.executionEpoch,
			});
		} else if (!kernelRunStatusToSubmissionOutcome(remote.status)) {
			try {
				await recordTediSubmissionStarted(context.db, {
					runId: run.id,
					organizationId: orgId,
					tediId: run.tediId,
					sourceKind: "skill_workflow",
				});
			} catch (error) {
				console.warn(
					`[${logPrefix}] active submission reconciliation failed for ${run.id}`,
					{ exception: safeExceptionTopology(error) },
				);
			}
		}
		const remoteOutcome = kernelRunStatusToSubmissionOutcome(remote.status);
		const settlementRun = remoteOutcome
			? await getSkillRun(context.db, run.id, orgId, context.env.ENVIRONMENT)
			: null;
		if (
			remoteOutcome &&
			settlementRun &&
			!settlementRun.restartRequestedAt &&
			!isPendingSkillWorkflowAdmission(settlementRun)
		) {
			await settleTediSubmission(context.db, {
				runId: run.id,
				organizationId: orgId,
				outcome: remoteOutcome,
				error: remote.status === "failed" ? remote.error : null,
				expectedWorkflowExecutionEpoch:
					remote.executionEpoch ?? run.executionEpoch ?? 0,
			});
		}
		if (remote.status !== run.status) {
			// Cognitive-event bridge — a completed skill run is the tedi
			// "using" a skill; surface it on the runtime spine. Terminal success
			// only, tedi-scoped, best-effort.
			if (remote.status === "completed" && run.tediId) {
				const episodeTrace = episodeTraceId(context.headers);
				context.waitUntil?.(
					insertRuntimeEvent(context, {
						organizationId: orgId,
						tediId: run.tediId,
						kind: "skill.used",
						...(episodeTrace
							? { runtimeMetadata: { traceId: episodeTrace } }
							: {}),
						payload: {
							skillRunId: run.id,
							skillId: run.skillId,
							skillSlug: run.skillSlug ?? null,
							workflowInstanceId: run.workflowInstanceId ?? null,
						},
						createdAt: remote.completedAt ?? new Date().toISOString(),
					}).catch((err) =>
						console.warn("[CognitiveBridge] skill.used emit failed", {
							exception: safeExceptionTopology(err),
						}),
					),
				);
			}
			// Emit the runtime event only on the first observed status transition.
			// The human-facing alert is reconciled separately below because the
			// runtime may have persisted the failed D1 status before this API read.
			if (remote.status === "failed" && run.tediId) {
				const episodeTrace = episodeTraceId(context.headers);
				const errorText =
					typeof remote.error === "string"
						? remote.error
						: remote.error != null
							? JSON.stringify(remote.error)
							: null;
				const errorPreview = errorText ? errorText.slice(0, 500) : null;
				const observedAt = remote.completedAt ?? new Date().toISOString();
				context.waitUntil?.(
					insertRuntimeEvent(context, {
						organizationId: orgId,
						tediId: run.tediId,
						kind: "skill.failed",
						...(episodeTrace
							? { runtimeMetadata: { traceId: episodeTrace } }
							: {}),
						payload: {
							skillRunId: run.id,
							skillId: run.skillId,
							skillSlug: run.skillSlug ?? null,
							workflowInstanceId: run.workflowInstanceId ?? null,
							error: errorPreview,
						},
						createdAt: observedAt,
					}).catch((err) =>
						console.warn("[CognitiveBridge] skill.failed emit failed", {
							exception: safeExceptionTopology(err),
						}),
					),
				);
			}
		}
		// Reconcile the human alert on every failed observation, not only on a
		// status transition. The skill runtime writes the shared D1 row before an
		// API reader may observe it, so `remote.status === run.status === failed`
		// is normal. The deterministic sourceIntentId makes this safe to repeat.
		if (remote.status === "failed" && run.tediId) {
			const remoteErrorText =
				typeof remote.error === "string"
					? remote.error
					: remote.error != null
						? JSON.stringify(remote.error)
						: null;
			// The runtime may omit an error from a later status observation after
			// persisting it to the shared run row. Classify from that durable value
			// before falling back to the observation so competing readers retain the
			// same per-skill source intent.
			const errorText = run.error ?? remoteErrorText;
			const alert = createSkillRunFailedWorkItem(context, {
				orgId,
				run,
				errorPreview: errorText ? errorText.slice(0, 500) : null,
				observedAt: remote.completedAt ?? new Date().toISOString(),
			}).catch((err) =>
				console.warn("[CognitiveBridge] skill.failed work-item alert failed", {
					exception: safeExceptionTopology(err),
				}),
			);
			if (context.waitUntil) context.waitUntil(alert);
			else await alert;
		}
		// Reconcile recovery on every completed observation, not only the first
		// status transition. The runtime may have persisted the terminal D1 row
		// before this API read, and existing successful runs must be able to heal
		// alerts minted before this lifecycle was deployed.
		// Even when the status string is unchanged, /status may have repaired an
		// accepted restart's provisional row or settled a fast new epoch. Re-read
		// the shared D1 row so stale terminal output/intent never leaks back.
		const refreshed = await getSkillRun(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
		);
		const currentRun = (refreshed ?? run) as SkillRun;
		const retired = Boolean(
			currentRun.workflowRetiredAt ||
			currentRun.error === "REVOKED" ||
			currentRun.error?.startsWith("REVOKED:"),
		);
		return {
			run: await captureSkillRunCostSummary(context, orgId, currentRun),
			engine: retired ? null : (remote.engine ?? null),
		};
	} catch (err) {
		console.warn(`[${logPrefix}] refresh failed for ${run.id}`, {
			exception: safeExceptionTopology(err),
		});
	}

	// Engine refresh failed, but a terminal D1 row can still receive its
	// first-observation cost rollup from durable evidence (fail-soft inside).
	return {
		run: await captureSkillRunCostSummary(context, orgId, run),
		engine: null,
	};
}
