/**
 * Sample tasks a tedi repeats: one that repeats already, with earlier runs, and
 * a finished one to start with. Changes last for this local session.
 */

import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { RepeatRunPage } from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	dayIn,
	moveDay,
	nextRepeatDay,
	repeatStart,
	resumedRepeatDay,
	type TaskRepeat,
	tediRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import { fid, RpcError, TEDI_JUNO, TEDI_NOVA } from "./core";
import { TEDIS } from "./tedis";
import { workItem } from "./work";

const timeZone = "Europe/Berlin";
const today = () => dayIn(timeZone, new Date());
const weekly: TaskRepeat = { cron: "0 0 * * 1", timeZone };
const nextMonday = nextRepeatDay(weekly, today());

const task = (
	n: number,
	title: string,
	tediId: string,
	change: Partial<WorkItem>,
): WorkItem => ({
	...workItem(
		n,
		title,
		change.disposition === "completed" ? "done" : "todo",
		tediId,
		"normal",
		new Date().toISOString(),
	),
	disposition: "accepted",
	executorType: "tedi",
	executorId: tediId,
	reviewPolicy: "none",
	acceptanceContract: { version: 1, doneLooksLike: "The report is linked." },
	...change,
});

const BRIEF = "Sum up last week’s client replies";
const first = fid("70", 0x90);
/** More weeks than one page of runs shows. */
const WEEKS = 44;
const run = (weeksAgo: number) => {
	const n = 0x92 + WEEKS - weeksAgo;
	const dueDate = moveDay(nextMonday, -7 * weeksAgo);
	return task(n, BRIEF, TEDI_NOVA, {
		dueDate,
		startAt: repeatStart(weekly, dueDate),
		disposition: weeksAgo ? "completed" : "accepted",
		completedAt: weeksAgo ? `${dueDate}T06:12:00.000Z` : null,
		metadata: {
			repeats: weekly,
			repeatsSetBy: "dev-operator",
			repeatSeries: first,
			repeatOf: weeksAgo === WEEKS ? first : fid("70", n - 1),
		},
	});
};

/** Newest last. */
const ITEMS: WorkItem[] = [
	task(0x90, BRIEF, TEDI_NOVA, {
		disposition: "completed",
		completedAt: `${moveDay(nextMonday, -7 * WEEKS - 4)}T09:30:00.000Z`,
	}),
	...Array.from({ length: WEEKS + 1 }, (_, index) => run(WEEKS - index)),
	task(0x91, "Compare this month’s supplier prices", TEDI_JUNO, {
		disposition: "completed",
		completedAt: `${moveDay(today(), -1)}T14:05:00.000Z`,
	}),
];

const seriesOf = (item: WorkItem) =>
	String(item.metadata?.repeatSeries ?? item.id);
const find = (id: string) => ITEMS.find((item) => item.id.startsWith(id));

const RUNS_SHOWN = 20;

export function localRepeatRuns(input: {
	id: string;
	cursor?: { id: string };
}): RepeatRunPage {
	const workItem = find(input.id);
	if (!workItem) throw new RpcError("NOT_FOUND", "Work item not found");
	const runs = ITEMS.filter((item) => seriesOf(item) === seriesOf(workItem))
		.map(({ id, dueDate, disposition, handedInAt, completedAt }) => ({
			id,
			dueDate,
			disposition,
			handedInAt,
			completedAt,
		}))
		.reverse();
	const from = runs.findIndex((run) => run.id === input.cursor?.id) + 1;
	const page = runs.slice(from, from + RUNS_SHOWN);
	const last = page.at(-1);
	return {
		runs: page,
		nextCursor:
			last && from + RUNS_SHOWN < runs.length
				? { at: new Date().toISOString(), id: last.id }
				: null,
	};
}

export function repeatingWorkItem(id: string) {
	const workItem = find(id);
	if (!workItem) return undefined;
	const { runs, nextCursor } = localRepeatRuns({ id });
	return {
		workItem,
		canRepeat:
			workItem.disposition === "completed" &&
			!runs.some((item) => item.disposition === "accepted"),
		canSetRepeat: workItem.disposition === "accepted",
		canMoveDates: workItem.disposition === "accepted",
		canEditDetails: workItem.disposition === "accepted",
		...(runs.length > 1
			? { repeatRuns: runs, repeatRunsNextCursor: nextCursor }
			: {}),
	};
}

export function repeatLocalTask(input: {
	id: string;
	repeats: TaskRepeat;
	dueDate: string;
}): WorkItem {
	const done = find(input.id);
	if (!done) throw new RpcError("NOT_FOUND", "Work item not found");
	const next = task(0x90 + ITEMS.length, done.title, done.executorId!, {
		dueDate: input.dueDate,
		startAt: repeatStart(input.repeats, input.dueDate),
		metadata: {
			repeats: input.repeats,
			repeatsSetBy: "dev-operator",
			repeatSeries: seriesOf(done),
			repeatOf: done.id,
		},
	});
	ITEMS.push(next);
	return next;
}

export function changeLocalRepeat(input: {
	id: string;
	accountableOwnerType?: "user" | "tedi";
	accountableOwnerId?: string;
	dueDate?: string | null;
	planning?: { repeats?: TaskRepeat | null; repeatsPaused?: true | null };
}): WorkItem | undefined {
	const item = find(input.id);
	const rule = item && tediRepeat(item);
	if (!item || !rule) return undefined;
	if (input.accountableOwnerType && input.accountableOwnerId) {
		item.accountableOwnerType = input.accountableOwnerType;
		item.accountableOwnerId = input.accountableOwnerId;
	}
	const { planning } = input;
	if (planning?.repeats === null) {
		item.disposition = "cancelled";
		item.cancelledAt = new Date().toISOString();
	}
	let due = input.dueDate ?? item.dueDate!;
	if (planning?.repeatsPaused === null)
		due = resumedRepeatDay(rule.repeat, due, today());
	const repeat = planning?.repeats ?? rule.repeat;
	item.dueDate = due;
	item.startAt = repeatStart(repeat, due);
	item.metadata = { ...item.metadata, ...planning, repeats: repeat };
	item.version += 1;
	return { ...item };
}

export function repeatingScheduleRows(): OsScheduleRow[] {
	return ITEMS.flatMap((item): OsScheduleRow[] => {
		const rule = item.disposition === "accepted" ? tediRepeat(item) : null;
		if (!rule) return [];
		const earlier = find(String(item.metadata?.repeatOf));
		return [
			{
				kind: "task",
				id: item.id,
				name: item.title,
				tediId: item.executorId ?? undefined,
				source:
					TEDIS.find((tedi) => tedi.id === item.executorId)?.displayName ??
					"Tedi",
				enabled: !rule.paused,
				cron: "cron" in rule.repeat ? rule.repeat.cron : null,
				...("afterDoneDays" in rule.repeat
					? { afterDoneDays: rule.repeat.afterDoneDays }
					: {}),
				nextRunAt: item.dueDate,
				lastResult: earlier?.completedAt
					? { status: "completed", at: earlier.completedAt }
					: null,
				canManage: true,
			},
		];
	});
}
