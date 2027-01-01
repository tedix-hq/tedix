/**
 * Sample data for "What credits paid for": last week and this week hold
 * recorded use, every older week holds none.
 */

import type {
	WeeklyUsage,
	WeeklyUsageRun,
} from "@tedix/api-contract/schemas/billing-weekly-usage";
import { TEDI_MILES, TEDI_NOVA } from "./core";
import { PROJECTS, WORK_ITEMS, workItemId } from "./work";

const DAY_MS = 86_400_000;

function monday(at: number) {
	const day = new Date(at);
	return (
		Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) -
		((day.getUTCDay() + 6) % 7) * DAY_MS
	);
}

const taskLink = (n: number) => ({
	id: workItemId(n),
	title: WORK_ITEMS[n - 1]?.title ?? "Sample task",
	href: `/work/items/${workItemId(n)}`,
});

function run(
	runId: string,
	credits: number,
	status: WeeklyUsageRun["status"],
	rest: Partial<WeeklyUsageRun>,
): WeeklyUsageRun {
	return {
		runId,
		credits,
		status,
		kind: "work",
		title: null,
		href: null,
		person: "Local Operator",
		tedi: "Nova",
		...rest,
	};
}

export function weeklyUsageFixture(input: { week?: string }): WeeklyUsage {
	const now = Date.now();
	const start = monday(input.week ? Date.parse(input.week) : now - 7 * DAY_MS);
	const window = {
		week: new Date(start).toISOString().slice(0, 10),
		from: new Date(start).toISOString(),
		to: new Date(start + 7 * DAY_MS).toISOString(),
		scope: "organization" as const,
	};
	const empty = { tasks: 0, files: 0, messages: 0 };
	if (start < monday(now) - 7 * DAY_MS)
		return {
			...window,
			recorded: false,
			totalCredits: 0,
			totals: empty,
			people: [],
			tedis: [],
			projects: [],
			topRuns: [],
			unsuccessful: { count: 0, credits: 0, runs: [] },
			unknownRuns: 0,
			tasks: [],
			files: [],
		};
	const first = taskLink(1);
	const second = taskLink(2);
	const third = taskLink(3);
	const failed = run("run-sample-failed", 380, "failed", {
		title: second.title,
		href: second.href,
		tedi: "Miles",
		person: "Sam Rivera",
	});
	const stopped = run("run-sample-stopped", 140, "stopped", {
		kind: "chat",
		href: "/chat",
		person: "Sam Rivera",
	});
	const row = (
		id: string | null,
		name: string | null,
		credits: number,
		tasks: number,
		files: number,
		messages: number,
	) => ({ id, name, credits, tasks, files, messages });
	return {
		...window,
		recorded: true,
		totalCredits: 1_860,
		totals: { tasks: 2, files: 2, messages: 14 },
		people: [
			row("dev-operator", "Local Operator", 1_020, 1, 2, 9),
			row("dev-teammate", "Sam Rivera", 610, 1, 0, 5),
			row(null, null, 230, 0, 0, 0),
		],
		tedis: [
			row(TEDI_NOVA, "Nova", 1_180, 1, 2, 11),
			row(TEDI_MILES, "Miles", 520, 1, 0, 3),
			row(null, null, 160, 0, 0, 0),
		],
		projects: [
			row(PROJECTS[0]!.id, PROJECTS[0]!.name, 940, 2, 2, 8),
			row(null, null, 920, 0, 0, 6),
		],
		topRuns: [
			run("run-sample-report", 620, "succeeded", {
				title: first.title,
				href: first.href,
			}),
			failed,
			run("run-sample-chat", 240, "succeeded", {
				kind: "chat",
				href: "/chat",
			}),
		],
		unsuccessful: { count: 2, credits: 520, runs: [failed, stopped] },
		unknownRuns: 0,
		tasks: [first, third],
		files: [
			{ id: "file-sample-1", title: "Weekly revenue report", href: "/outputs" },
			{
				id: "file-sample-2",
				title: "Customer follow-up list",
				href: "/outputs",
			},
		],
	};
}
