import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
	refusalSentence,
	type GateFailureKind,
	type GateVerdict,
} from "./push-gate-failure";
import type { CandidateTiming, Lane } from "./push-train-types";

export type Holder = {
	pid: number;
	startedAt: number;
	train?: boolean;
	/** Ticket names in the running train, so waiters can tell they are in it. */
	lanes?: string[];
};

/** Lanes per candidate. A rejected candidate splits in halves, so a bad lane costs O(log n) gates. */
const MAX_TRAIN_LANES = 12;
const HISTORY_KEEP = 200;
const HISTORY_WINDOW_MS = 48 * 60 * 60_000;

export type TrainRecord = {
	startedAt: number;
	finishedAt: number;
	lanes: number;
	dryRun?: boolean;
	candidates?: CandidateTiming[];
	/** Ordered splits of rejected candidates. The last group for a ticket wins. */
	retryGroups?: string[][];
};

export type RetryRecord = {
	key: string;
	gate: string;
	result: "failed" | "passed";
	at: number;
	/** Whose failure it was; a record without one predates kinds and counts as "change". */
	kind?: GateFailureKind;
	/** The gate's own reason, so a refusal stays explainable after its run folder is gone. */
	detail?: string;
};

/**
 * Waiting tickets that can join this train, oldest first, up to `max`.
 * Incompatible tickets (no lane snapshot, other dry-run mode, changed
 * checkout) are skipped rather than ending the train; they keep their place
 * and take the lock themselves next. Only runners that can each authorize
 * their own commit can share a train across sessions.
 */
export function selectTrain<T extends { lane: Lane | null }>(
	waiting: T[],
	dryRun: boolean,
	unchanged: (lane: Lane) => boolean,
	max = MAX_TRAIN_LANES,
): (T & { lane: Lane })[] {
	const train: (T & { lane: Lane })[] = [];
	for (const entry of waiting) {
		if (train.length >= max) break;
		const lane = entry.lane;
		if (!lane || lane.dryRun !== dryRun || !unchanged(lane)) continue;
		const first = train[0]?.lane;
		const independent =
			first?.branch === null &&
			lane.branch === null &&
			first.authSocket &&
			lane.authSocket;
		if (
			first &&
			(!lane.agentSession ||
				!first.agentSession ||
				(lane.agentSession !== first.agentSession && !independent))
		)
			continue;
		train.push({ ...entry, lane });
	}
	return train;
}

export function readHistory(file: string): TrainRecord[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as TrainRecord)
			.filter(
				(record) =>
					Number.isFinite(record.startedAt) &&
					Number.isFinite(record.finishedAt) &&
					Number.isFinite(record.lanes),
			);
	} catch {
		return [];
	}
}

export function recordTrain(file: string, record: TrainRecord) {
	const history = readHistory(file);
	const kept = history.filter(
		(entry, index) =>
			index >= history.length - (HISTORY_KEEP - 1) ||
			entry.finishedAt >= record.finishedAt - HISTORY_WINDOW_MS,
	);
	writeFileSync(
		`${file}.tmp`,
		[...kept, record].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
	);
	renameSync(`${file}.tmp`, file);
}

/** Keep unfinished splits separate across lock holds, including across holders. */
export function resumeTrain(
	waiting: string[],
	history: TrainRecord[],
): string[] {
	const groups = new Map<string, string[]>();
	for (const { retryGroups } of history) {
		for (const group of retryGroups ?? []) {
			for (const ticket of group) groups.set(ticket, group);
		}
	}
	const first = groups.get(waiting[0] ?? "");
	return waiting.filter((ticket) => groups.get(ticket) === first);
}

export function readRetryHistory(file: string): RetryRecord[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as RetryRecord)
			.filter(
				(record) =>
					typeof record.key === "string" &&
					typeof record.gate === "string" &&
					(record.result === "failed" || record.result === "passed") &&
					Number.isFinite(record.at),
			);
	} catch {
		return [];
	}
}

export function recordRetry(file: string, record: RetryRecord) {
	const kept = readRetryHistory(file).slice(-(HISTORY_KEEP - 1));
	writeFileSync(
		`${file}.tmp`,
		[...kept, record].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
	);
	renameSync(`${file}.tmp`, file);
}

/**
 * Records a rejected push against its key and returns the sentence to print.
 * A gate that main fails too is not this change's failure and leaves no record.
 */
export function chargeRejection(
	file: string,
	key: string,
	verdict: GateVerdict,
	now = Date.now(),
): string {
	if (verdict.kind !== "main")
		recordRetry(file, {
			key,
			gate: verdict.gate,
			result: "failed",
			at: now,
			kind: verdict.kind,
			...(verdict.detail ? { detail: verdict.detail } : {}),
		});
	return refusalSentence({ reason: "gate", verdict });
}

const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60000))} min`;

/**
 * The line a waiting process prints: its place, the running train, and an
 * estimate from the median of recent lock holds (trains of up to
 * MAX_TRAIN_LANES lanes). No history means no estimate rather than a guess.
 */
export function waitNote({
	ticket,
	tickets,
	holder,
	history,
	now,
}: {
	ticket: string;
	tickets: string[];
	holder: Holder | null;
	history: TrainRecord[];
	now: number;
}): string {
	const inTrain = holder?.lanes?.includes(ticket) ?? false;
	const running = holder
		? holder.lanes?.length
			? `a train of ${holder.lanes.length} lanes has run for ${minutes(now - holder.startedAt)}`
			: `a push has run for ${minutes(now - holder.startedAt)}`
		: "the lock is free";
	if (inTrain) return `push: your lane is in the running train; ${running}.`;
	const ahead = tickets
		.slice(0, Math.max(tickets.indexOf(ticket), 0))
		.filter((name) => !holder?.lanes?.includes(name)).length;
	const durations = history
		.slice(-10)
		.map((record) => record.finishedAt - record.startedAt)
		.sort((a, b) => a - b);
	const place = `push: ${ahead} waiting ahead of you; ${running}`;
	if (!durations.length) return `${place}.`;
	const median = durations[Math.floor(durations.length / 2)]!;
	const remaining = holder ? Math.max(median - (now - holder.startedAt), 0) : 0;
	const start = remaining + Math.floor(ahead / MAX_TRAIN_LANES) * median;
	return `${place}. Estimated start in ~${minutes(start)}, done in ~${minutes(start + median)} (recent lock holds: ${minutes(median)} median).`;
}
