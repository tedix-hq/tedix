import { getOrganizationById } from "../organizations/records";
import { workItemPurposeFor } from "../work-items/purpose";
import { createWorkItem } from "../work-items/work-item-create";
import { getWorkItemBySourceIntentId } from "../work-items/work-item-reads";
import { isUniqueConstraintError } from "../../utils/unique-constraint";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import type { DbClient } from "../../client";
import type { PlatformDomainEnv } from "@tedix/worker-kit/platform-hosts";
import { DEFAULT_COGNITIVE_RUNTIME_BACKEND } from "@tedix/api-contract/utils/runtime-events";
import { insertTediRuntimeEvent } from "../tedi-runtime-event-writes";
import { updateTediRuntimeActivity } from "../tedis";
import { hasSkillFailureNotice } from "../skill-stop-notice";
import { recordSkillRunOutcome } from "../skill-usage";

type RunIdentity = {
	id: string;
	skillId: string;
	skillSlug: string | null;
	tediId: string | null;
	workflowInstanceId: string | null;
};

// A status read and the dispatcher can observe the same transition together.
export async function recordSkillRunEvent(
	db: DbClient,
	input: {
		orgId: string;
		run: RunIdentity;
		epoch: number;
		status: "completed" | "failed";
		errorPreview: string | null;
		observedAt: string;
		traceId?: string;
	},
) {
	const { run, status, observedAt } = input;
	if (!run.tediId) return;
	const row = await insertTediRuntimeEvent(db, {
		id: `skill-run:${input.orgId}:${run.id}:${input.epoch}:${status}`,
		organizationId: input.orgId,
		tediId: run.tediId,
		kind: status === "completed" ? "skill.used" : "skill.failed",
		runtimeBackend: DEFAULT_COGNITIVE_RUNTIME_BACKEND,
		...(input.traceId ? { runtimeMetadata: { traceId: input.traceId } } : {}),
		createdAt: observedAt,
		payload: {
			skillRunId: run.id,
			skillId: run.skillId,
			skillSlug: run.skillSlug,
			workflowInstanceId: run.workflowInstanceId,
			...(status === "failed" ? { error: input.errorPreview } : {}),
		},
	});
	if (row)
		await updateTediRuntimeActivity(db, run.tediId, observedAt, {
			heartbeat: false,
		});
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
 * status and an operator's triage survive; a resolved item is never reopened).
 * A run that fails after that item was completed is news again and gets its own
 * item; a cancelled item keeps this skill's failures quiet
 * and a racing insert that loses on the unique index is treated as reuse.
 *
 * Fail-soft: runs inside waitUntil with a catch at the call site — alerting
 * must never break reconciliation.
 */
export async function createSkillRunFailedWorkItem(
	context: { db: DbClient; env: PlatformDomainEnv },
	input: {
		orgId: string;
		run: RunIdentity;
		createdBy: string | null;
		epoch: number;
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

	if (input.createdBy === "schedule" && input.epoch === 0) {
		// A status read can race the runtime between the terminal write and the
		// notice. Give the canonical outcome recorder a chance to finish it first.
		try {
			await recordSkillRunOutcome(context.db, input.run.id);
		} catch (error) {
			console.warn("[skill-runs] scheduled failure outcome not recorded", {
				error: error instanceof Error ? error.name : "unknown",
			});
		}
	}
	try {
		if (
			await hasSkillFailureNotice(context.db, {
				organizationId: input.orgId,
				skillId: input.run.skillId,
				runId: input.run.id,
			})
		)
			return;
	} catch (error) {
		// Two items are better than a failure nobody hears about.
		console.warn("[skill-runs] failure notice not checked", {
			error: error instanceof Error ? error.name : "unknown",
		});
	}

	// Dedup key is per skill, not per run or error class: a skill that fails on a
	// cron cadence (or with shifting error text) would otherwise mint many
	// high-severity items. The latest error class lives in metadata.
	// Failures of one skill converge on ONE open row; reuse it when it exists.
	const errorClass = skillRunErrorClass(input.errorPreview);
	let sourceIntentId = `skill-run-failed:${input.run.skillId}`;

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
	for (;;) {
		const existing = await getWorkItemBySourceIntentId(context.db, {
			orgId: input.orgId,
			sourceIntentId,
		});
		if (!existing) break;
		// A later read of an old failed run must not raise it again.
		if (
			existing.disposition !== "completed" ||
			!existing.completedAt ||
			existing.metadata?.skillRunId === input.run.id ||
			Date.parse(existing.completedAt) >= Date.parse(input.observedAt)
		)
			return;
		sourceIntentId = `skill-run-failed:${input.run.skillId}:after:${existing.id}`;
	}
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
