import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { nextLocalCronTime } from "./local-cron-time";
import type { WorkflowDispatchContext } from "./workflow-start-watchdog";

export type CronPacingSchedule =
	| { everyMs: number }
	| { expr: string; tz?: string };

export interface CronPacingState {
	open?: {
		workflowId: string;
		admittedAt: number;
		schedule: CronPacingSchedule;
		fireKey?: string;
	};
	eligibleAt?: number;
	finishedAt?: number;
	finishedWorkflowId?: string;
	lastFireKey?: string;
	deferred?: { reason: string; at: number; eligibleAt?: number };
}

type Storage = Pick<DurableObjectStorage, "transaction">;
const CRON_RECONCILE_AFTER_MS = 3_600_000;
export const cronPacingKey = (name: string) => `cron-pacing:${name}`;

/** Reserve before any external await. DO transactions serialize competing fires. */
export async function reserveCronTask(
	storage: Storage,
	input: {
		name: string;
		workflowId: string;
		fireKey: string;
		schedule: CronPacingSchedule;
		now: number;
		scheduledFor?: number;
	},
): Promise<CronPacingState["deferred"]> {
	return storage.transaction(async (tx) => {
		const key = cronPacingKey(input.name);
		const state = (await tx.get<CronPacingState>(key)) ?? {};
		// Adopt pre-upgrade dispatches by name, including superseded schedule IDs.
		// A missing start timestamp or old record is uncertainty, never capacity.
		if (!state.open) {
			const contexts = await tx.list<WorkflowDispatchContext>({
				prefix: "wfctx:",
			});
			for (const [contextKey, context] of contexts) {
				if (
					context.cron?.name !== input.name ||
					contextKey === `wfctx:${state.finishedWorkflowId}`
				)
					continue;
				state.open = {
					workflowId: contextKey.slice("wfctx:".length),
					admittedAt: context.admittedAt ?? 0,
					schedule: input.schedule,
				};
				break;
			}
		}
		let deferred: CronPacingState["deferred"];
		if (state.open) {
			deferred = {
				reason:
					input.now - state.open.admittedAt >= CRON_RECONCILE_AFTER_MS
						? "reconciliation_required"
						: "previous_run_open",
				at: input.now,
			};
		} else if (state.lastFireKey === input.fireKey) {
			deferred = { reason: "fire_already_finished", at: input.now };
		} else if (state.finishedAt !== undefined) {
			const next = nextEligibleAt(input.schedule, state.finishedAt);
			// An edited local calendar may now have an earlier slot. The
			// saved eligibility timestamp was calculated for the old schedule.
			const eligibleAt =
				"tz" in input.schedule && input.schedule.tz !== undefined
					? next
					: Math.max(state.eligibleAt ?? 0, next);
			if (
				input.now < eligibleAt ||
				(input.scheduledFor !== undefined && input.scheduledFor < eligibleAt)
			) {
				deferred = { reason: "completion_cooldown", at: input.now, eligibleAt };
			}
		}
		if (deferred) state.deferred = deferred;
		else {
			state.open = {
				workflowId: input.workflowId,
				admittedAt: input.now,
				schedule: input.schedule,
				fireKey: input.fireKey,
			};
			delete state.deferred;
		}
		await tx.put(key, state);
		return deferred;
	});
}

/** Release a fire that threw before dispatch without changing completion history. */
export async function releaseCronTask(
	storage: Storage,
	name: string,
	workflowId: string,
): Promise<void> {
	await storage.transaction(async (tx) => {
		const key = cronPacingKey(name);
		const state = await tx.get<CronPacingState>(key);
		if (state?.open?.workflowId !== workflowId) return;
		delete state.open;
		await tx.put(key, state);
	});
}

/** Seal the fire once; redrives never call this or release the slot. */
export async function finishCronTask(
	storage: Storage,
	name: string,
	workflowId: string,
	now: number,
): Promise<void> {
	await storage.transaction(async (tx) => {
		const key = cronPacingKey(name);
		const state = await tx.get<CronPacingState>(key);
		if (state?.open?.workflowId !== workflowId) return;
		await tx.put(key, {
			...state,
			open: undefined,
			// Older reservations stored the key directly on the pacing state.
			lastFireKey: state.open.fireKey ?? state.lastFireKey,
			finishedAt: now,
			finishedWorkflowId: workflowId,
			eligibleAt: nextEligibleAt(state.open.schedule, now),
		});
	});
}

function nextEligibleAt(
	schedule: CronPacingSchedule,
	finishedAt: number,
): number {
	if ("everyMs" in schedule) return finishedAt + schedule.everyMs;
	// Zoned jobs begin again at the first calendar slot after completion.
	// Comparing consecutive gaps would apply a weekend or DST gap to a
	// different pair of days and suppress a valid weekday occurrence.
	if (schedule.tz !== undefined) {
		return nextLocalCronTime(schedule.expr, schedule.tz, finishedAt);
	}
	const first = Date.parse(nextSkillScheduleFireAt(schedule.expr, finishedAt));
	const second = Date.parse(nextSkillScheduleFireAt(schedule.expr, first));
	return finishedAt + second - first;
}
