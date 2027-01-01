import { resolveSkillWorkflowExecution } from "./skill-workflow-execution";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import type { DbClient } from "@tedix/db/client";
import { listActiveSkillPersonalResourceDelegations } from "@tedix/db/queries/personal-resource-delegations";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { readWorkspaceTedi } from "@tedix/db/queries/os-workspace-access/tedi";
import { hasActiveHumanMembership } from "@tedix/db/queries/member-reads";
import {
	advanceSkillScheduleToSlot,
	recordPausedSkillScheduleSlot,
	recordSkillScheduleDispatch,
	recordSkillScheduleRetry,
	recordSkillScheduleSuppressed,
} from "@tedix/db/queries/skill-schedules/dispatch";
import {
	DEPARTED_TEDI_SCHEDULE_REASON,
	pauseSkillSchedule,
} from "@tedix/db/queries/skill-schedules/lifecycle";
import { raiseSkillStoppedNotice } from "@tedix/db/queries/skill-stop-notice";
import type { SkillSchedule } from "@tedix/db/schema/cognitive";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { z } from "zod";
import { recordTediSubmissionStarted } from "../kernel/runtime-submission-bridge";
import { scheduledPersonalResourceEnvelope } from "./personal-resource-delegation-source";
import { skillGatewayIssue } from "./skill-owner-tedi-check";
import { skillGatewayNamespaces } from "./skill-tedi-move";
import {
	type makeTediBudgetProbe,
	type ScheduledBudgetClass,
	scheduledBudgetClassForSkillSlug,
} from "./skill-schedule-budget";
import { readRunsAt } from "./workspace-schedules";

const scheduledRuntimeResponseSchema = z.object({
	runId: z.string().trim().min(1),
	workflowInstanceId: z.string().trim().min(1),
	deduplicated: z.boolean().optional(),
});

const MAX_RUNTIME_ERROR_BYTES = 4 * 1024;

export type ScheduledBudgetSuppression = {
	admissionClass: ScheduledBudgetClass;
	reason: string;
	resetAt: string;
};

type ScheduleAdmission =
	| { status: "rescheduled" }
	| { status: "dispatched" | "deduplicated"; runId: string }
	| { status: "skipped"; runId: string; error: string }
	| {
			status: "suppressed";
			error: string;
			budget?: ScheduledBudgetSuppression;
	  };

export class PermanentScheduleAdmissionError extends Error {
	constructor(
		message: string,
		readonly runsAt?: ReturnType<typeof readRunsAt>,
	) {
		super(message);
	}
}

/** Check the skill, its budget and its manifest, then hand the run to the skill runtime. */
export async function admitScheduledRun(
	env: CloudflareEnv & { SKILL_RUNTIME: Fetcher },
	db: DbClient,
	schedule: SkillSchedule,
	input: {
		observedAt: string;
		scheduledTime: number;
		idempotencyKey: string;
		retryOf?: string;
		budgetProbe: Awaited<ReturnType<typeof makeTediBudgetProbe>>;
	},
): Promise<ScheduleAdmission> {
	const skill = await getSkillEntry(
		db,
		schedule.skillId,
		schedule.organizationId,
	);
	if (!skill || skill.tediId !== schedule.tediId) {
		throw new PermanentScheduleAdmissionError(
			"scheduled skill or owning tedi no longer matches",
		);
	}
	if (
		skill.tags?.includes("workflow-improvement") ||
		!["active", "proven", "crystallized"].includes(skill.lifecycleState ?? "")
	) {
		await pauseSkillSchedule(db, skill.id, schedule.organizationId);
		// An improvement proposal is a working copy and an archived skill was
		// put away on purpose; the owner is told only when a skill they rely
		// on stopped.
		if (
			!skill.tags?.includes("workflow-improvement") &&
			skill.lifecycleState !== "archived"
		) {
			await raiseSkillStoppedNotice(db, {
				organizationId: schedule.organizationId,
				skillId: skill.id,
				cause: { kind: "inactive" },
				now: input.observedAt,
			}).catch((error) => {
				console.warn("[skill-scheduler] skill-stopped notice not filed", {
					skillId: skill.id,
					error: error instanceof Error ? error.name : "unknown",
				});
			});
		}
		return {
			status: "suppressed",
			error: "Skill is inactive or an improvement proposal; schedule paused",
		};
	}
	const runsAt = readRunsAt({}, skill.content ?? "");
	const owner = await readWorkspaceTedi(
		db,
		schedule.organizationId,
		schedule.tediId,
	);
	if (!owner)
		throw new PermanentScheduleAdmissionError(
			"Scheduled tedi no longer exists",
			runsAt,
		);
	if (
		owner.ownerUserId &&
		!(await hasActiveHumanMembership(
			db,
			schedule.organizationId,
			owner.ownerUserId,
		))
	) {
		const error = DEPARTED_TEDI_SCHEDULE_REASON;
		await pauseSkillSchedule(db, skill.id, schedule.organizationId, error);
		return { status: "suppressed", error };
	}
	const nextFireAt = () =>
		nextSkillScheduleFireAt(
			schedule.cron,
			runsAt
				? Math.max(Date.parse(schedule.nextFireAt), input.scheduledTime)
				: schedule.nextFireAt,
			runsAt,
		);
	if (runsAt) {
		const fireAt = input.retryOf ? schedule.lastFireAt! : schedule.nextFireAt;
		const localFire = nextSkillScheduleFireAt(
			schedule.cron,
			Date.parse(fireAt) - 1,
			runsAt,
		);
		// Expired slots are advanced before admission, so they create no skipped run.
		if (
			Date.parse(localFire) !== Date.parse(fireAt) ||
			input.scheduledTime - Date.parse(fireAt) >= 30 * 60000
		) {
			if (!input.retryOf)
				await advanceSkillScheduleToSlot(db, schedule, nextFireAt());
			return { status: "rescheduled" };
		}
	}
	if (owner.status === "paused") {
		const error = "The tedi was paused when this run was due.";
		if (input.retryOf) return { status: "suppressed", error };
		const runId = await recordPausedSkillScheduleSlot(db, schedule, {
			nextFireAt: nextSkillScheduleFireAt(
				schedule.cron,
				schedule.nextFireAt,
				runsAt,
			),
			skillRevision: skill.revision,
			skillSlug: skill.slug,
			runtimeEnvironment: env.ENVIRONMENT ?? "production",
			reason: error,
		});
		return runId
			? { status: "skipped", runId, error }
			: { status: "rescheduled" };
	}
	const budgetClass = scheduledBudgetClassForSkillSlug(skill.slug);
	// Budget-aware suppression: if the owning tedi's background inference
	// lane is exhausted for the day, skip the dispatch (it would only be
	// rejected at admission) and advance to the next occurrence, which
	// re-probes once the UTC window resets. Fail-open inside the probe.
	const budget = await input.budgetProbe(schedule.tediId, budgetClass);
	if (budget.exhausted) {
		const fireDay = new Date(input.scheduledTime);
		const resetAt =
			budget.resetAt ??
			new Date(
				Date.UTC(
					fireDay.getUTCFullYear(),
					fireDay.getUTCMonth(),
					fireDay.getUTCDate() + 1,
				),
			).toISOString();
		const reason =
			budget.reason ?? `${budgetClass} inference budget exhausted for the day`;
		// A retry leaves the schedule where the original fire put it.
		if (!input.retryOf) {
			await recordSkillScheduleSuppressed(db, {
				scheduleId: schedule.id,
				scheduledFireAt: schedule.nextFireAt,
				nextFireAt: nextFireAt(),
				reason,
				resetAt,
				admissionClass: budgetClass,
			});
		}
		return {
			status: "suppressed",
			error: reason,
			budget: { admissionClass: budgetClass, reason, resetAt },
		};
	}
	const {
		skillDoc,
		capabilityManifest: manifest,
		workflowSource,
	} = resolveSkillWorkflowExecution(skill);
	if (!workflowSource) {
		throw new PermanentScheduleAdmissionError(
			"SKILL_NOT_EXECUTABLE: missing scripts/workflow.ts",
			runsAt,
		);
	}
	if (
		!manifest.schedule ||
		manifest.schedule.cron !== schedule.cron ||
		manifest.schedule.enabled !== schedule.enabled
	) {
		throw new PermanentScheduleAdmissionError(
			"skill schedule projection drifted from its manifest",
			runsAt,
		);
	}
	const gatewayIssue = await skillGatewayIssue(db, {
		organizationId: schedule.organizationId,
		tediId: schedule.tediId,
		namespaces: skillGatewayNamespaces(manifest),
	});
	if (gatewayIssue)
		throw new PermanentScheduleAdmissionError(gatewayIssue, runsAt);
	// Owner consent covers this worker skill until revoked or expired; the
	// credential path re-validates every use, so the scheduler only carries it forward.
	const resourceAccessEnvelope = scheduledPersonalResourceEnvelope(
		skill.revision
			? await listActiveSkillPersonalResourceDelegations(db, {
					organizationId: schedule.organizationId,
					tediId: schedule.tediId,
					skillId: skill.id,
					now: input.observedAt,
				})
			: [],
	);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-Service-Binding": "true",
	};
	if (env.PLATFORM_SERVICE_TOKEN) {
		headers.Authorization = `Bearer ${env.PLATFORM_SERVICE_TOKEN}`;
	}
	const response = await env.SKILL_RUNTIME.fetch("https://skill-runtime/run", {
		method: "POST",
		headers,
		body: JSON.stringify({
			idempotencyKey: input.idempotencyKey,
			skillId: skill.id,
			skillSlug: skill.slug,
			skillRevision: skill.revision,
			orgId: schedule.organizationId,
			tediId: schedule.tediId,
			params: schedule.params,
			workflowSource,
			skillDoc,
			capabilityManifest: manifest,
			...(resourceAccessEnvelope ? { resourceAccessEnvelope } : {}),
			createdBy: "schedule",
		}),
	});
	if (!response.ok) {
		const body = await readBytesCapped(response, MAX_RUNTIME_ERROR_BYTES);
		const detail = body
			? new TextDecoder().decode(body).slice(0, 500)
			: "response body exceeded the size limit";
		throw new Error(
			`skill runtime admission failed (${response.status}): ${detail}`,
		);
	}
	const parsed = scheduledRuntimeResponseSchema.safeParse(
		await response.json().catch(() => undefined),
	);
	if (!parsed.success) {
		throw new Error("skill runtime returned an invalid admission response");
	}
	const dispatched = parsed.data;
	await recordTediSubmissionStarted(db, {
		tediId: schedule.tediId,
		runId: dispatched.runId,
		organizationId: schedule.organizationId,
		sourceKind: "skill_workflow",
	});
	if (input.retryOf) {
		await recordSkillScheduleRetry(db, {
			scheduleId: schedule.id,
			failedRunId: input.retryOf,
			runId: dispatched.runId,
		});
	} else {
		await recordSkillScheduleDispatch(db, {
			scheduleId: schedule.id,
			scheduledFireAt: schedule.nextFireAt,
			nextFireAt: nextFireAt(),
			runId: dispatched.runId,
		});
	}
	return {
		status: dispatched.deduplicated ? "deduplicated" : "dispatched",
		runId: dispatched.runId,
	};
}
