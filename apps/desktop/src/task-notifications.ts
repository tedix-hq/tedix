import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./shell";
import type { RunningTask } from "./status";

/** How a task that ran on this Mac ended, as a notification says it. */
export type TaskEnd = "finished" | "landed" | "needs-you" | "failed";

export interface TaskNotice {
	itemId: string;
	title?: string;
	end: TaskEnd;
}

/** What the receipt of a run says now; undefined when it is gone. */
export interface TaskReceipt {
	phase?: unknown;
	outcome?: unknown;
}

const LIVE = new Set(["preparing", "admitted", "running", "settling"]);
/** A run whose receipt stays live this long after it stopped showing is dropped. */
const GIVE_UP_MS = 6 * 60 * 60_000;
const REMEMBERED = 500;

/**
 * `wait`: the runner has not recorded the end yet. `skip`: nothing to say,
 * such as a cancelled run or a start that was put off for later.
 */
export function taskEnd(receipt: TaskReceipt): TaskEnd | "wait" | "skip" {
	if (receipt.outcome === "waiting_on_user") return "needs-you";
	if (typeof receipt.phase === "string" && LIVE.has(receipt.phase))
		return "wait";
	if (receipt.phase !== "settled") return "skip";
	switch (receipt.outcome) {
		case "succeeded":
			return "finished";
		case "landed_unverified":
			return "landed";
		case "failed":
		case "rejected":
		case "expired":
			return "failed";
		default:
			return "skip";
	}
}

export function taskNoticeText(notice: TaskNotice): {
	title: string;
	body: string;
} {
	const title = {
		finished: "Task finished",
		landed: "Task landed, waiting for a check",
		"needs-you": "A task needs your answer",
		failed: "Task didn’t finish",
	}[notice.end];
	return {
		title,
		body: notice.title?.trim() || "Open it to see what happened.",
	};
}

/** One run's receipt: the same item can run again under another receipt. */
function runKey(task: RunningTask): string {
	return `${task.runnerKey ?? ""}/${task.receipt ?? task.itemId}`;
}

/**
 * Turns successive lists of tasks running on this Mac into notices. Only a
 * run this app saw running can produce one, so runs that ended before the
 * app started stay quiet. A run that stops showing waits for its receipt to
 * record the end, which also covers a status read that missed it; each run
 * produces at most one notice.
 */
export class TaskNotifier {
	private running = new Map<string, RunningTask>();
	private ending = new Map<string, { task: RunningTask; since: number }>();
	private told = new Set<string>();

	constructor(
		private readonly read: (
			task: RunningTask,
		) => TaskReceipt | undefined = readTaskReceipt,
	) {}

	observe(active: RunningTask[], now = Date.now()): TaskNotice[] {
		const current = new Map(active.map((task) => [runKey(task), task]));
		for (const [key, task] of this.running)
			if (!current.has(key)) this.ending.set(key, { task, since: now });
		for (const key of current.keys()) this.ending.delete(key);
		this.running = current;

		const notices: TaskNotice[] = [];
		for (const [key, { task, since }] of this.ending) {
			const receipt = this.read(task);
			const end = receipt ? taskEnd(receipt) : "skip";
			if (end === "wait" && now - since < GIVE_UP_MS) continue;
			this.ending.delete(key);
			if (end === "wait" || end === "skip" || this.told.has(key)) continue;
			this.remember(key);
			notices.push({ itemId: task.itemId, title: task.title, end });
		}
		return notices;
	}

	private remember(key: string): void {
		this.told.add(key);
		if (this.told.size > REMEMBERED)
			this.told.delete(this.told.values().next().value as string);
	}
}

/** Reads the receipt a runner keeps for a task under ~/.tedix/dispatchers. */
export function readTaskReceipt(task: RunningTask): TaskReceipt | undefined {
	if (!task.runnerKey || !task.receipt) return undefined;
	try {
		return JSON.parse(
			readFileSync(
				join(configDir(), "dispatchers", task.runnerKey, task.receipt),
				"utf8",
			),
		) as TaskReceipt;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		// Caught mid-write: the next poll reads it again.
		return { phase: "running" };
	}
}
