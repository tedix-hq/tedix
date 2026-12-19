import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DispatchItem } from "./lane-dispatch-projection";
import {
	executorName,
	LocalExecutorPreflightError,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { ToolLoad } from "./lane-tool-load";
import { backoffEta } from "./scheduler-backoff";

// Whole percent, except within a point of the 35% Clef threshold, where a value
// just under it would otherwise round up and read as meeting the threshold.
export function likelyPercent(likely: number): string {
	const percent = likely * 100;
	return Math.abs(percent - 35) < 1
		? percent.toFixed(1)
		: String(Math.round(percent));
}

export function toolChoiceKey(item: DispatchItem, failedAttemptId?: string) {
	const revision = `${item.id}:${item.version}`;
	return failedAttemptId ? `${revision}:${failedAttemptId}` : revision;
}

/**
 * The load facts behind a pick, in plain words: the busiest other tool
 * offered and the chosen tool's recent record.
 */
export function loadNote(
	chosen: LocalExecutor,
	offered: LocalExecutor[],
	load: Record<LocalExecutor, ToolLoad>,
	policy?: RoutingPolicy,
): string {
	const parts: string[] = [];
	const running = (executor: LocalExecutor) => load[executor]?.running ?? 0;
	const busiest = offered
		.filter((executor) => executor !== chosen)
		.sort((a, b) => running(b) - running(a))[0];
	if (busiest && running(busiest) > running(chosen))
		parts.push(
			`${executorName(busiest, policy)} is running ${running(busiest)} tasks, ${executorName(chosen, policy)} ${running(chosen)}`,
		);
	const recent = load[chosen]?.recent;
	if (recent?.total)
		parts.push(
			`${executorName(chosen, policy)} finished ${recent.finished} of ${recent.total} tasks in 14 days`,
		);
	return parts.length ? `. ${parts.join("; ")}` : "";
}

/** Why a tool cannot take Work, in plain words, from its routing refusal. */
export function unavailableDetail(executor: string, error: Error): string {
	const name = executorName(executor);
	const until = error.message.match(
		new RegExp(`${executor}: budget backoff until (\\S+?)\\)?(?:;|$)`),
	)?.[1];
	if (until && Number.isFinite(Date.parse(until)))
		return `${name} is out of credits or at its usage limit until ${backoffEta(Date.parse(until))}`;
	if (new RegExp(`${executor}: \\d+% remaining`).test(error.message))
		return `${name} is near its usage limit`;
	const pace = error.message.match(
		new RegExp(`${executor}: ahead of weekly pace; (.+?)\\)?(?:;|$)`),
	)?.[1];
	if (pace) return `${name} is ahead of its weekly pace: ${pace}`;
	if (error instanceof LocalExecutorPreflightError)
		return `${name} failed its start check`;
	return `${name} cannot take Work: ${error.message.replace(`${executor}: `, "")}`.slice(
		0,
		300,
	);
}

/** Read the newest persisted choice for this revision, including after a restart. */
export function runnerChoice(
	comments: Pick<WorkItemComment, "body" | "createdAt">[],
	version: number,
	afterAttemptId?: string,
): Record<string, unknown> | null {
	for (const comment of [...comments].sort((a, b) =>
		b.createdAt.localeCompare(a.createdAt),
	)) {
		const line = comment.body
			.split("\n")
			.find((line) => line.startsWith("Runner choice: "));
		if (!line) continue;
		try {
			const choice: unknown = JSON.parse(line.slice("Runner choice: ".length));
			if (
				isRecord(choice) &&
				choice.workVersion === version &&
				(!afterAttemptId || choice.afterAttemptId === afterAttemptId)
			)
				return choice;
		} catch {}
	}
	return null;
}
