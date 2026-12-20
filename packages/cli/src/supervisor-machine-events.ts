import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	SUPERVISOR_MACHINE_EVENT_KINDS,
	type SupervisorMachineEvents,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { configDir } from "./supervise-runtime";
import { logFilePath, tailLines } from "./supervise-logs";

type Kind = (typeof SUPERVISOR_MACHINE_EVENT_KINDS)[number];

const WINDOW_MS = 24 * 3_600_000;
/** About a day of supervisor.log on a busy machine. */
const TAIL_LINES = 3_000;
const MAX_RECENT = 20;
const PER_KIND = 5;

/**
 * Only these lines are reported. They name runners and the CLI, never an
 * organization or a Work Item, so every organization the supervisor serves
 * may see them.
 */
const PATTERNS: { kind: Kind; pattern: RegExp }[] = [
	{
		kind: "watchdog_kill",
		pattern: /^runners: (\S+) missed its lane pass due \S+ by \d+s; killing/,
	},
	{ kind: "runner_exit", pattern: /^runners: (\S+) exited \(/ },
	{ kind: "supervisor_start", pattern: /^supervisor started\b/ },
	{ kind: "supervisor_stop", pattern: /^supervisor stopped\b/ },
	{
		kind: "health_report_failed",
		pattern: /^dispatcher (\S+) health report failed after/,
	},
	{ kind: "cli_update", pattern: /^update: installed Tedix CLI / },
];

function classify(text: string) {
	for (const { kind, pattern } of PATTERNS) {
		const match = pattern.exec(text);
		if (match) return { kind, runner: match[1]?.slice(0, 64) };
	}
	return null;
}

function supervisorEvents(env: NodeJS.ProcessEnv, now: number) {
	const counts = Object.fromEntries(
		SUPERVISOR_MACHINE_EVENT_KINDS.map((kind) => [kind, 0]),
	) as Record<Kind, number>;
	const recent: SupervisorMachineEvents["recent"] = [];
	const path = logFilePath(configDir(env), false);
	if (!existsSync(path)) return { counts, recent, coveredFrom: now };
	let coveredFrom = now;
	for (const line of tailLines(path, TAIL_LINES).split("\n")) {
		const space = line.indexOf(" ");
		const at = Date.parse(line.slice(0, space));
		if (!Number.isFinite(at) || at > now || now - at > WINDOW_MS) continue;
		coveredFrom = Math.min(coveredFrom, at);
		const text = line.slice(space + 1).trim();
		const event = classify(text);
		if (!event) continue;
		counts[event.kind]++;
		recent.push({
			at: new Date(at).toISOString(),
			kind: event.kind,
			...(event.runner ? { runner: event.runner } : {}),
			text: text.slice(0, 300),
		});
	}
	// Keep the newest few of each kind so frequent report failures cannot hide a kill.
	const kept = SUPERVISOR_MACHINE_EVENT_KINDS.flatMap((kind) =>
		recent.filter((event) => event.kind === kind).slice(-PER_KIND),
	)
		.sort((a, b) => a.at.localeCompare(b.at))
		.slice(-MAX_RECENT);
	return { counts, recent: kept, coveredFrom };
}

function processAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const QUEUE_TAIL_BYTES = 128 * 1024;

function queueTail(path: string, lines: number) {
	return tailLines(path, lines, undefined, QUEUE_TAIL_BYTES);
}

function lastJsonLine(path: string): Record<string, unknown> | null {
	try {
		const last = queueTail(path, 1);
		return last ? (JSON.parse(last) as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export type PushQueueState = SupervisorMachineEvents["pushQueues"][number] & {
	/** Lanes in the train running now; null when nothing runs or a single push holds the lock. */
	holderLanes: number | null;
	/** The newest finished trains, oldest first. */
	lastTrains: { lanes: number; seconds: number }[];
};

const LAST_TRAINS = 3;

function readLastTrains(path: string): PushQueueState["lastTrains"] {
	const trains: PushQueueState["lastTrains"] = [];
	try {
		for (const line of queueTail(path, LAST_TRAINS).split("\n")) {
			try {
				const row = JSON.parse(line) as Record<string, unknown>;
				if (
					typeof row.startedAt === "number" &&
					typeof row.finishedAt === "number" &&
					typeof row.lanes === "number" &&
					row.finishedAt >= row.startedAt
				)
					trains.push({
						lanes: row.lanes,
						seconds: Math.round((row.finishedAt - row.startedAt) / 1000),
					});
			} catch {}
		}
	} catch {}
	return trains;
}

/** The `bun run push` queue each runner checkout shares, read without changing it. */
export function readPushQueues(
	configRoot: string,
	now: number,
): PushQueueState[] {
	const root = join(configRoot, "runner-repos");
	const queues: PushQueueState[] = [];
	let repos: string[] = [];
	try {
		repos = readdirSync(root).sort();
	} catch {
		return queues;
	}
	for (const repo of repos) {
		const common = join(root, repo, ".git");
		const queueDir = join(common, "push-queue");
		if (!existsSync(queueDir)) continue;
		try {
			const tickets = readdirSync(queueDir).filter((name) => {
				const pid = Number(name.split("-")[1]);
				return Number.isInteger(pid) && pid > 0 && processAlive(pid);
			});
			const waiting = tickets.length;
			// A ticket name starts with its arrival time; zero marks a priority push.
			const arrivals = tickets
				.map((name) => Number(name.split("-")[0]))
				.filter((at) => Number.isFinite(at) && at > 0);
			const oldestWaitingSince = arrivals.length
				? new Date(Math.min(...arrivals)).toISOString()
				: null;
			const holder = lastJsonLine(join(common, "push-queue.lock"));
			const holderSince =
				typeof holder?.pid === "number" &&
				processAlive(holder.pid) &&
				typeof holder.startedAt === "number"
					? new Date(holder.startedAt).toISOString()
					: null;
			const train = lastJsonLine(join(common, "push-queue-history.jsonl"));
			const retries = join(common, "push-queue-retries.jsonl");
			let failedGatesLastHour = 0;
			if (existsSync(retries) && statSync(retries).size > 0)
				for (const line of queueTail(retries, 500).split("\n")) {
					try {
						const row = JSON.parse(line) as { result?: unknown; at?: unknown };
						if (
							row.result === "failed" &&
							typeof row.at === "number" &&
							now - row.at < 3_600_000
						)
							failedGatesLastHour++;
					} catch {}
				}
			queues.push({
				repo: repo.slice(0, 64),
				waiting,
				oldestWaitingSince,
				holderSince,
				lastTrainFinishedAt:
					typeof train?.finishedAt === "number"
						? new Date(train.finishedAt).toISOString()
						: null,
				failedGatesLastHour,
				holderLanes:
					holderSince && Array.isArray(holder?.lanes)
						? holder.lanes.length
						: null,
				lastTrains: readLastTrains(join(common, "push-queue-history.jsonl")),
			});
		} catch {
			// One unreadable queue must not hide the others.
		}
		if (queues.length >= 10) break;
	}
	return queues;
}

export function supervisorMachineEvents(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
): SupervisorMachineEvents | undefined {
	try {
		const { coveredFrom, ...events } = supervisorEvents(env, now);
		return {
			observedAt: new Date(now).toISOString(),
			// The log tail may cover less than a day; counts describe what it covers.
			windowStartedAt: new Date(coveredFrom).toISOString(),
			...events,
			pushQueues: readPushQueues(configDir(env), now).map((queue) => ({
				repo: queue.repo,
				waiting: queue.waiting,
				oldestWaitingSince: queue.oldestWaitingSince,
				holderSince: queue.holderSince,
				lastTrainFinishedAt: queue.lastTrainFinishedAt,
				failedGatesLastHour: queue.failedGatesLastHour,
			})),
		};
	} catch {
		return undefined;
	}
}
