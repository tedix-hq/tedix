import type { ConversationWorkStatus } from "@tedix/api-contract/schemas/workspace-work-chat";
import { WorkItemReadinessStateSchema } from "@tedix/api-contract/schemas/work-readiness";
import type { DispatcherHealthReportRow } from "@tedix/db/schema/dispatcher-health";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { isRecord } from "@tedix/api-contract/utils/is-record";

function utc(value: string | null | undefined) {
	const time = value ? Date.parse(value) : NaN;
	return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

type State = Pick<
	ConversationWorkStatus,
	"state" | "explanation" | "nextAction"
> &
	Partial<Pick<ConversationWorkStatus, "reason" | "availableSlots">>;

const openWork = "Open Work to see the latest details.";
const waitingOnPerson: State = {
	state: "blocked",
	reason: "waiting_on_user",
	explanation: "Work is waiting for a person to respond.",
	nextAction: "Open Work to see who needs to respond.",
};

function runnerHold(detail: string): State {
	const state = "blocked";
	if (
		/^Dispatcher admission held|^New runs (?:are )?paused|^Runner (?:is )?paused/i.test(
			detail,
		)
	)
		return {
			state,
			reason: "runner_paused",
			explanation: "The runner is paused.",
			nextAction: "Ask the machine owner to resume when ready.",
		};
	if (
		/^Free disk space|disk (?:space|pressure|floor)|^Storage preflight/i.test(
			detail,
		)
	)
		return {
			state,
			reason: "disk_hold",
			explanation: "The runner needs more disk space to start this Work.",
			nextAction: "Ask the machine owner to check available disk space.",
		};
	if (/^Machine run cap reached| is at its run limit/i.test(detail))
		return {
			state,
			reason: "capacity_hold",
			explanation: "The runner has no free slots for this Work.",
			nextAction: "Wait for a slot to open.",
			availableSlots: 0,
		};
	if (/^Free RAM|^macOS memory pressure/i.test(detail))
		return {
			state,
			reason: "memory_hold",
			explanation: "The runner needs more free memory.",
			nextAction: "Wait for memory to become available.",
		};
	if (/usage (?:pace floor|limit)|weekly allowance|budget/i.test(detail))
		return {
			state,
			reason: "budget_hold",
			explanation: "The runner reports a usage or budget hold.",
			nextAction: openWork,
		};
	if (/network\.provider_reachability/i.test(detail))
		return {
			state,
			reason: "runner_hold",
			explanation:
				"The runner cannot reach its AI provider, so it has not started this task.",
			nextAction: "The runner checks again by itself. Do not start it twice.",
		};
	if (/^Waiting for an eligible routing decision/i.test(detail))
		return {
			state,
			reason: "runner_hold",
			explanation: "The runner has no AI model it may use for this task yet.",
			nextAction:
				"The runner tries again by itself. Open Work to see why or choose another runner.",
		};
	return {
		state,
		reason: "runner_hold",
		explanation: "A runner reported a hold for this Work.",
		nextAction: openWork,
	};
}

/** A runner that this task is not meant for says nothing about its wait. */
const NOT_THIS_RUNNER =
	/^Work (?:outside the runner project|is not assigned to|requires the \S+ repository)/i;

/**
 * What the runners that could take a queued task last reported. This is their
 * general state; only a skip that names the task confirms why it waits.
 */
function queuedForRunner(
	executor: string | null,
	reports: readonly DispatcherHealthReportRow[],
	observedAt: string,
): Pick<State, "explanation" | "nextAction"> {
	const lanes = reports.filter(
		(report) =>
			report.duty?.kind === "service" &&
			(executor === "any-local"
				? report.executor !== "supervisor"
				: report.executor === executor),
	);
	const queued = "Queued for a runner. No run has started yet.";
	if (!lanes.length)
		return {
			explanation: `${queued} No matching runner has reported recently.`,
			nextAction:
				"Check that the runner’s computer is awake and Tedix is open. The task stays queued.",
		};
	const running = lanes.filter((report) => report.running);
	if (!running.length)
		return {
			explanation: `${queued} The matching runner is turned off.`,
			nextAction:
				"Turn the runner on, or open Work to choose another. The task stays queued.",
		};
	const troubled = (report: DispatcherHealthReportRow) =>
		Boolean(
			report.duty?.dispatcherHoldReason ||
			report.duty?.admission?.holdReason ||
			/network\.provider_reachability/i.test(report.topReason ?? "") ||
			report.duty?.providers?.some(
				(provider) =>
					provider.id === report.executor &&
					(!provider.connected ||
						(provider.backoffUntil && provider.backoffUntil > observedAt)),
			),
		);
	return running.every(troubled)
		? {
				explanation: `${queued} The matching runner is online but reports a problem. It is not confirmed as the reason this task waits.`,
				nextAction:
					"Open Computers to check the runner. The task stays queued.",
			}
		: {
				explanation: `${queued} A matching runner is online.`,
				nextAction: "The runner picks it up by itself. Do not start it twice.",
			};
}

const readinessExplanation = {
	purpose_blocked: "Work is waiting for its purpose to be confirmed.",
	dependencies_blocked: "Work is waiting for a dependency.",
	capability_blocked: "Work needs a capability before it can start.",
	approval_blocked: "Work needs approval before it can start.",
	budget_blocked: "Work reached its budget or run limit.",
	resource_blocked: "Work is waiting for a required resource.",
	task_contract_blocked:
		"Work needs clearer instructions or acceptance criteria.",
	evaluation_required: "Work is on hold pending another check.",
	not_before: "Work is waiting for its scheduled start time.",
} satisfies Partial<
	Record<
		(typeof WorkItemReadinessStateSchema.enum)[keyof typeof WorkItemReadinessStateSchema.enum],
		string
	>
>;

export function projectConversationWorkStatus({
	item,
	attempt,
	reports,
	describeRunners,
	wait,
	readiness,
	delivery,
	observedAt,
	freshAfter,
}: {
	item: Pick<
		WorkItem,
		| "id"
		| "disposition"
		| "dispatchState"
		| "executorType"
		| "executorId"
		| "acceptedAt"
		| "completedAt"
		| "cancelledAt"
		| "updatedAt"
	>;
	attempt:
		| Pick<
				WorkAttempt,
				| "id"
				| "runtimeState"
				| "outcome"
				| "startedAt"
				| "finishedAt"
				| "expiresAt"
				| "metadata"
		  >
		| undefined;
	reports: readonly DispatcherHealthReportRow[];
	/** False when reports could not be read or are no longer sampled. */
	describeRunners: boolean;
	wait: boolean | "approval" | "person";
	readiness?: string;
	delivery: ConversationWorkStatus["delivery"];
	observedAt: string;
	freshAfter: string;
}): ConversationWorkStatus {
	const updatedAt = utc(item.updatedAt);
	const matching = reports
		.flatMap((report) => {
			const activity = report.duty?.activity?.current.find(
				({ id }) => id === item.id,
			);
			const skips = report.duty?.skips;
			const skip =
				skips &&
				skips.observedAt >= freshAfter &&
				(!updatedAt || skips.observedAt >= updatedAt) &&
				skips.observedAt <= observedAt
					? skips.entries.find(
							({ workItemId, reason }) =>
								workItemId === item.id && !NOT_THIS_RUNNER.test(reason),
						)
					: undefined;
			return report.observedAt >= freshAfter &&
				report.observedAt <= observedAt &&
				(activity || skip)
				? [{ report, activity, skip }]
				: [];
		})
		.sort((a, b) => b.report.observedAt.localeCompare(a.report.observedAt));
	const starting = matching.find(
		({ activity, report }) =>
			activity?.phase === "starting" &&
			report.running &&
			report.observedAt >= (utc(attempt?.startedAt) ?? updatedAt ?? freshAfter),
	);
	const native = matching
		.flatMap(({ activity, report }) => {
			const progress = activity?.nativeActivity;
			return report.running &&
				progress &&
				attempt &&
				progress.observedAt >= attempt.startedAt &&
				progress.observedAt >= freshAfter &&
				progress.observedAt <= report.observedAt
				? [progress]
				: [];
		})
		.sort((a, b) => b.observedAt.localeCompare(a.observedAt))
		.at(0);
	const hold = matching.find(({ skip }) => skip)?.skip;
	const pause = attempt?.metadata?.pause;
	const pausedAt =
		attempt?.runtimeState === "waiting" &&
		isRecord(pause) &&
		!pause.resumedAt &&
		typeof pause.pausedAt === "string"
			? utc(pause.pausedAt)
			: null;
	const finishedAt = utc(attempt?.finishedAt);
	const startedAt = utc(attempt?.startedAt);
	const expiresAt = utc(attempt?.expiresAt);
	const terminalAt = utc(item.cancelledAt ?? item.completedAt) ?? finishedAt;
	const outcome =
		item.disposition === "cancelled" ? "cancelled" : (attempt?.outcome ?? null);

	let status: State;
	let progress: string | null = null;
	let progressAt: string | null = null;
	if (
		item.disposition === "completed" ||
		item.disposition === "cancelled" ||
		(outcome && outcome !== "waiting_on_user" && outcome !== "expired" && !wait)
	) {
		status = {
			state: "terminal",
			explanation:
				delivery === "failed"
					? "The result could not be delivered to this chat."
					: item.disposition === "cancelled"
						? "Work was cancelled."
						: outcome === "succeeded"
							? "The run succeeded."
							: outcome === "landed_unverified" &&
								  item.disposition !== "completed"
								? "The change reached main and is waiting for verification."
								: outcome === "failed" || outcome === "rejected"
									? "The run ended without an accepted result."
									: item.disposition === "completed"
										? "Work was closed."
										: "The run ended.",
			nextAction:
				delivery === "failed"
					? "Open Work to see the result. Do not rerun it."
					: openWork,
			...(delivery === "failed" ? { reason: "delivery_failed" } : {}),
		};
		progress =
			item.disposition === "cancelled"
				? "Work was cancelled"
				: finishedAt
					? "The run recorded its outcome"
					: terminalAt
						? "Work was closed"
						: null;
		progressAt = progress ? terminalAt : null;
	} else if (
		outcome === "expired" ||
		(attempt && !outcome && expiresAt && expiresAt <= observedAt)
	) {
		status = {
			state: "blocked",
			reason: "lease_expired",
			explanation:
				"The runner’s lease expired. The run can no longer be confirmed active.",
			nextAction:
				"Check Work for a result or a newer run before starting again.",
		};
		progress = finishedAt ? "The lease expired" : "The run started";
		progressAt = finishedAt ?? startedAt;
	} else if (wait === "approval") {
		status = {
			state: "blocked",
			reason: "work_hold",
			explanation: "Work needs approval to continue.",
			nextAction: "Open Work to review the approval request.",
		};
	} else if (
		wait ||
		outcome === "waiting_on_user" ||
		pausedAt ||
		attempt?.runtimeState === "waiting"
	) {
		status =
			wait === "person" || outcome === "waiting_on_user"
				? waitingOnPerson
				: pausedAt
					? {
							state: "blocked",
							reason: "runner_paused",
							explanation: "The run was paused.",
							nextAction: "Open Work to see who can resume it.",
						}
					: {
							state: "blocked",
							reason: "work_hold",
							explanation: "Work has a saved hold.",
							nextAction: openWork,
						};
		progress = pausedAt ? "The run was paused" : null;
		progressAt = pausedAt;
	} else if (attempt?.runtimeState === "running" && !expiresAt) {
		status = {
			state: "blocked",
			reason: "lease_unknown",
			explanation: "The runner’s current lease is unknown.",
			nextAction: openWork,
		};
		progress = "The run started";
		progressAt = startedAt;
	} else if (attempt?.runtimeState === "running") {
		status = {
			state: "running",
			explanation: "A runner has started this task.",
			nextAction: "Use Run controls to send a follow-up without interrupting.",
		};
		const labels = {
			provider_progress: "The model made progress",
			provider_waiting: "Waiting for the model",
			tool_pending: "A tool is queued",
			tool_running: "A tool is running",
			approval_wait: "Waiting for approval",
			provider_stall_warning: "The runner reported a slow model response",
			provider_stall_stopped: "The runner paused after a stalled response",
			provider_stalled: "The runner reported a stalled model response",
		} satisfies Record<NonNullable<typeof native>["state"], string>;
		progress = native ? labels[native.state] : "The run started";
		progressAt = utc(native?.observedAt) ?? startedAt;
		if (native?.state === "approval_wait") {
			status = {
				state: "blocked",
				reason: "runner_hold",
				explanation: "The runner needs approval to continue.",
				nextAction: "Review the request on the runner’s computer.",
			};
		} else if (
			native?.state === "provider_stalled" ||
			native?.state === "provider_stall_stopped"
		) {
			status = {
				state: "blocked",
				reason: "runner_hold",
				explanation: "The runner still holds this task.",
				nextAction:
					"Check the latest steps in Run controls before deciding whether to stop.",
			};
		} else if (native?.state === "provider_stall_warning") {
			status.nextAction =
				"Check the latest steps in Run controls or wait for a response.";
		}
	} else if (readiness && Object.hasOwn(readinessExplanation, readiness)) {
		status = {
			state: "blocked",
			reason: readiness === "budget_blocked" ? "budget_hold" : "work_hold",
			explanation:
				readinessExplanation[readiness as keyof typeof readinessExplanation],
			nextAction: openWork,
		};
	} else if (starting) {
		status = {
			state: "preparing",
			explanation: "A runner is preparing this Work.",
			nextAction: "Wait for the runner to finish preparing.",
		};
		progress = "A runner started preparing";
		// The lane snapshot timestamps the observation, not the preparation itself.
	} else if (hold) {
		status = runnerHold(hold.reason);
		progress = "A runner reported a hold";
		progressAt = utc(hold.since);
	} else if (item.dispatchState === "held") {
		status = {
			state: "blocked",
			reason: "work_hold",
			explanation: "Work is on hold. The reason is unknown.",
			nextAction: openWork,
		};
	} else {
		const queued =
			item.disposition === "accepted" &&
			item.executorType === "external_agent" &&
			item.dispatchState === "ready" &&
			!attempt;
		status = {
			state: "queued",
			explanation:
				item.disposition !== "accepted"
					? "Work is waiting to be accepted."
					: queued
						? "Queued for a runner. No run has started yet."
						: "Waiting for a runner. The wait reason is unknown.",
			nextAction: openWork,
			...(queued &&
				describeRunners &&
				queuedForRunner(
					item.executorId,
					reports.filter(
						(report) =>
							report.observedAt >= freshAfter &&
							report.observedAt <= observedAt,
					),
					observedAt,
				)),
		};
		progressAt = utc(item.acceptedAt);
		progress = progressAt ? "Work was accepted" : null;
	}
	return {
		workItemId: item.id,
		attemptId: attempt?.id ?? null,
		outcome,
		progress,
		progressAt,
		observedAt,
		reason: null,
		availableSlots: null,
		delivery,
		...status,
	};
}

export function comparableWorkStatus(
	status: ConversationWorkStatus | undefined,
) {
	if (!status) return undefined;
	const { observedAt: _observedAt, ...facts } = status;
	return facts;
}
