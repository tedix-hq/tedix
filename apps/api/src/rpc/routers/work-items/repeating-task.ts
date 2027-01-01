import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	dayIn,
	repeatHandoff,
	repeatHandoffDateProblem,
	repeatStart,
	resumedRepeatDay,
	type TaskRepeat,
	taskRepeat,
	tediRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import {
	fileNextCopy,
	hasLiveRun,
	latestStartReceipts,
	listRepeatRuns,
	repeatFinishedTediTask,
	repeatSeriesOf,
	saveRepeatHandoff,
} from "@tedix/db/queries/work-items/repeating-tasks";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import {
	userHoldsPermission,
	withAuthorization,
} from "../../orpc-authorization";
import { assertWorkItemAccess, resolveWorkItemId } from "./access-guards";
import { workItemOperatorAuthor } from "./operator-policy";
import { proposalTedi } from "./proposal-start-helpers";
import { workItemSpecificationActor } from "./specification-policy";
import { authOs, factoryOs } from "./work-authorization";
import {
	rethrowWorkItemPurposeError,
	rethrowWorkItemWriteError,
} from "./work-item-errors";

const RUNS_SHOWN = 20;

export const handOffRepeatProcedure = factoryOs.handOffRepeat.handler(
	async ({ input, context }) => {
		if (
			context.authType !== "user" ||
			context.tediId ||
			context.ownerHostSessionId ||
			context.externalAgentPrincipalId ||
			context.externalAgentSessionId ||
			context.externalAgentClientRecordId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A signed-in person must confirm this handoff.",
			);
		const {
			id,
			expectedWorkItemVersion,
			confirmedTargets: _confirmed,
			...plan
		} = input;
		const item = await assertWorkItemAccess(context, id);
		const actor = await workItemSpecificationActor(context, item, {
			id,
			planning: { repeats: plan.repeats },
		});
		const saved = repeatHandoff(item.metadata);
		if (saved?.requestId === plan.requestId) return item;
		const oldRule = taskRepeat(item.metadata);
		const oldDue = item.dueDate?.slice(0, 10);
		if (
			item.executorType !== "human" ||
			item.disposition !== "accepted" ||
			item.handedInAt ||
			!item.acceptanceContract ||
			item.acceptanceContract.taskContract ||
			item.reviewOfWorkItemId ||
			!oldRule ||
			!oldDue
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"Choose an open repeating task done by a person, with a due date.",
			);
		if (saved || item.version !== expectedWorkItemVersion)
			throw createError(
				ErrorCodes.CONFLICT,
				"The repeat has changed. Open it again to review the current dates.",
			);
		const now = new Date();
		const problem = repeatHandoffDateProblem(oldRule, oldDue, plan, now);
		if (problem) throw createError(ErrorCodes.BAD_REQUEST, problem);
		const updated = await saveRepeatHandoff(
			context.db,
			item,
			plan,
			actor,
			now.toISOString(),
		);
		if (updated) return updated;
		const current = await assertWorkItemAccess(context, id);
		if (repeatHandoff(current.metadata)?.requestId === plan.requestId)
			return current;
		throw createError(
			ErrorCodes.CONFLICT,
			"The task changed before the handoff was saved. Open it again to review.",
		);
	},
);

export function requireRepeatableTask(
	repeats: TaskRepeat,
	task: {
		executorType?: string | null;
		dueDate?: string | null;
		metadata?: WorkItem["metadata"];
	},
) {
	if (
		task.executorType &&
		task.executorType !== "human" &&
		!tediRepeat({ ...task, metadata: { ...task.metadata, repeats } })
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Only a task a person does can repeat from the start. To have a tedi do a task again, let it finish the task once, then choose Repeat this task on its page.",
		);
	if ("cron" in repeats && !task.dueDate)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose a due date first. It is the first day this task is due.",
		);
}

/**
 * The dates that follow from a change to a task a tedi repeats: it starts as
 * its due day begins, and one that goes on after a pause leaves out the days
 * that passed. Empty for every other task.
 */
export async function tediRepeatDates(
	context: BaseContext,
	item: WorkItem,
	input: {
		executorReference?: { type: string } | null;
		planning?: { repeats?: TaskRepeat | null; repeatsPaused?: true | null };
		dueDate?: string | null;
		startAt?: string | null;
	},
	actor: { type: string },
): Promise<{ dueDate?: string; startAt?: string }> {
	const { planning } = input;
	const after = tediRepeat({
		executorType:
			input.executorReference === undefined
				? item.executorType
				: input.executorReference?.type,
		metadata: {
			...item.metadata,
			...(planning?.repeats === undefined ? {} : { repeats: planning.repeats }),
		},
	});
	if (!after) {
		if (planning?.repeatsPaused !== undefined)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a task that a tedi repeats can be paused.",
			);
		return {};
	}
	if (planning?.repeats && actor.type !== "user")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The runs start for the person who sets how the task repeats, so a signed-in person has to change that.",
		);
	if (
		input.executorReference === undefined &&
		!planning?.repeats &&
		planning?.repeatsPaused === undefined &&
		input.dueDate === undefined &&
		input.startAt === undefined
	)
		return {};
	const stored = item.dueDate?.slice(0, 10);
	let due = input.dueDate === undefined ? stored : input.dueDate?.slice(0, 10);
	if (!due)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A task that a tedi repeats needs a due date: the day of its next run.",
		);
	if (planning?.repeatsPaused === null && !(await hasLiveRun(context.db, item)))
		due = resumedRepeatDay(
			after.repeat,
			due,
			dayIn(after.repeat.timeZone, new Date()),
		);
	const startAt = repeatStart(after.repeat, due);
	return {
		...(due === stored ? {} : { dueDate: due }),
		...(startAt === item.startAt ? {} : { startAt }),
	};
}

/** After a completion. If this fails, the scheduled job files the copy. */
export async function continueAfterCompletion(
	context: BaseContext,
	done: WorkItem,
): Promise<void> {
	try {
		await fileNextCopy(context.db, done, new Date());
	} catch (error) {
		console.warn("[repeating-tasks] next copy left to the scheduled job", {
			workItemId: done.id,
			error: error instanceof Error ? error.name : "unknown",
		});
	}
}

/** A page of the task's runs, and what the newest start of each open one answered. */
export async function readRepeatRuns(
	context: BaseContext,
	item: WorkItem,
	cursor?: { at: string; id: string },
) {
	const { runs, nextCursor } = await listRepeatRuns(context.db, {
		orgId: item.orgId,
		series: repeatSeriesOf(item),
		limit: RUNS_SHOWN,
		cursor,
	});
	const receipts = await latestStartReceipts(context.db, {
		orgId: item.orgId,
		workItemIds: runs
			.filter((run) => run.disposition === "accepted" && !run.handedInAt)
			.map((run) => run.id),
	});
	return {
		runs: runs.map((run) => {
			const startFailure = startFailureOf(receipts.get(run.id)?.metadata);
			return { ...run, ...(startFailure ? { startFailure } : {}) };
		}),
		nextCursor,
	};
}

export const listRepeatRunsProcedure = authOs.listRepeatRuns
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.handler(async ({ input, context }) =>
		readRepeatRuns(
			context,
			await assertWorkItemAccess(
				context,
				await resolveWorkItemId(context, input.id),
			),
			input.cursor,
		),
	);

export function startFailureOf(
	metadata: Record<string, unknown> | null | undefined,
): string | undefined {
	const receipt = metadata?.receipt;
	return isRecord(receipt) &&
		receipt.status === "failed" &&
		typeof receipt.summary === "string"
		? receipt.summary
		: undefined;
}

type Run = Awaited<ReturnType<typeof listRepeatRuns>>["runs"][number];

/** Why this task cannot be made to repeat now, in words for people. */
function repeatRefusal(item: WorkItem, runs: readonly Run[]): string | null {
	if (
		item.executorType !== "tedi" ||
		item.disposition !== "completed" ||
		!item.acceptanceContract ||
		item.reviewOfWorkItemId
	)
		return "Only a finished task that a tedi did can be repeated.";
	if (
		runs.some(
			(run) => run.disposition === "proposed" || run.disposition === "accepted",
		) ||
		// Its next run is filed within minutes.
		(taskRepeat(item.metadata) && runs[0]?.id === item.id)
	)
		return "This task repeats already. Open its next run to change that.";
	return null;
}

/**
 * Whoever may accept a task and use tedis may have one done again, also through
 * an agent that works for them. A tedi or an outside agent has nobody to start
 * the runs for.
 */
async function mayRepeat(context: BaseContext, item: WorkItem) {
	if (
		context.authType !== "user" ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.externalAgentSessionId ||
		context.externalAgentClientRecordId ||
		!userHoldsPermission(context, "tedis:update")
	)
		return null;
	return workItemOperatorAuthor(context, item, "acceptance").catch(() => null);
}

export async function canShowRepeat(
	context: BaseContext,
	item: WorkItem,
	runs: readonly Run[],
): Promise<boolean> {
	return !repeatRefusal(item, runs) && !!(await mayRepeat(context, item));
}

export const repeatProcedure = factoryOs.repeat.handler(
	async ({ input, context }) => {
		const done = await assertWorkItemAccess(context, input.id);
		const setBy = await mayRepeat(context, done);
		if (!setBy)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The runs start for a person, so a signed-in owner, admin or project operator has to do this. They can choose Repeat this task on the finished task's page.",
			);
		const now = new Date();
		if (input.dueDate < dayIn(input.repeats.timeZone, now))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose today or a later day for the next run.",
			);
		const { runs } = await listRepeatRuns(context.db, {
			orgId: done.orgId,
			series: repeatSeriesOf(done),
			limit: RUNS_SHOWN,
		});
		const refusal = repeatRefusal(done, runs);
		if (refusal) throw createError(ErrorCodes.CONFLICT, refusal);
		// A task given to "a tedi" repeats with the one that did it.
		const receipt =
			done.executorId === "tedi"
				? (
						await latestStartReceipts(context.db, {
							orgId: done.orgId,
							workItemIds: [done.id],
						})
					).get(done.id)?.metadata?.receipt
				: undefined;
		const doer =
			isRecord(receipt) && typeof receipt.tediId === "string"
				? receipt.tediId
				: done.executorId === "tedi"
					? undefined
					: (done.executorId ?? undefined);
		const tedi = await proposalTedi(
			context,
			done.orgId,
			doer,
			context.user?.sub,
		);
		if (!tedi)
			throw createError(
				ErrorCodes.CONFLICT,
				"The tedi that did this task is no longer available to you.",
			);
		try {
			const next = await repeatFinishedTediTask(context.db, done, {
				repeat: input.repeats,
				dueDate: input.dueDate,
				tediId: tedi.id,
				newestRunId: runs[0]?.id ?? done.id,
				setBy,
				now,
			});
			if (!next)
				throw createError(
					ErrorCodes.CONFLICT,
					"The project of this task is no longer active.",
				);
			return next;
		} catch (error) {
			rethrowWorkItemPurposeError(error);
			rethrowWorkItemWriteError(error);
		}
	},
);
