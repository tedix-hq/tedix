import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { runnerDisplayName, runnerExecutorName, t3Name } from "./runner-names";
import {
	laneTaskCount,
	type RunnerMachineGroup,
	runnerStatus,
	type WorkAttemptProjection,
} from "./work-runners";

/** Provider ids whose reported name is the company rather than the tool. */
const TOOL_NAMES: Record<string, string> = {
	claudeAgent: "Claude Code",
	"claude-code": "Claude Code",
};

/** Agents that host whichever tool Tedix picks for each task. */
const HOSTING_EXECUTORS = new Set(["t3", "any-local"]);

/** One running task of an agent host, run by its own tool. */
export type HostedSession = {
	key: string;
	workItem: { id: string; title?: string };
	tool: string;
	/** Agent host that runs it; its sessions are named after the host. */
	host?: string;
	startedAt?: string;
	observedAt: string;
};

type LaneWork = NonNullable<
	NonNullable<DispatcherHealthReport["duty"]>["activity"]
>["current"][number];

/** A host's tasks that no named session accounts for. */
export type UnmatchedLaneTasks = { current: LaneWork[]; count: number };

export type ComputerAgentRow =
	| {
			kind: "lane";
			key: string;
			name: string;
			lane: DispatcherHealthReport;
			/** Set when some of the host's tasks are shown as sessions. */
			unmatched?: UnmatchedLaneTasks;
	  }
	| { kind: "session"; key: string; name: string; session: HostedSession };

function sessionProvider(attempt: WorkAttemptProjection["attempt"]) {
	const metadata = isRecord(attempt.metadata) ? attempt.metadata : {};
	const routing = isRecord(metadata.routing) ? metadata.routing : {};
	if (
		typeof routing.executor !== "string" ||
		!HOSTING_EXECUTORS.has(routing.executor)
	)
		return null;
	const provider =
		typeof routing.modelProvider === "string" && routing.modelProvider
			? routing.modelProvider
			: typeof routing.providerKey === "string"
				? routing.providerKey.split("/")[0]
				: null;
	return {
		executor: routing.executor,
		provider: provider || null,
		machineName:
			typeof metadata.machineName === "string" ? metadata.machineName : null,
	};
}

/**
 * A host report owns its sessions. Running Attempts enrich them and provide
 * a fallback for older reports. Tasks without a named session stay visible.
 */
export function computerAgentRows(
	group: RunnerMachineGroup,
	running: readonly WorkAttemptProjection[],
	now: number,
): ComputerAgentRow[] {
	// Any reporting host can carry a session: a fresh idle report may not
	// have caught up with an Attempt that already started on this computer.
	const hosts = group.runners.filter(
		(lane) =>
			HOSTING_EXECUTORS.has(lane.executor) &&
			["busy", "idle", "needs_you"].includes(runnerStatus(lane, now).kind),
	);
	const labels = new Map(
		group.runners.flatMap((lane) =>
			(lane.duty?.providers ?? []).map(({ id, name }) => [id, name] as const),
		),
	);
	const toolName = (provider: string) =>
		(Object.hasOwn(TOOL_NAMES, provider) ? TOOL_NAMES[provider] : undefined) ??
		labels.get(provider) ??
		runnerExecutorName(provider);
	const live = running.filter(
		({ attempt }) =>
			attempt.runtimeState === "running" &&
			(!attempt.expiresAt || Date.parse(attempt.expiresAt) > now),
	);
	const byAttempt = new Map(live.map(({ attempt }) => [attempt.id, attempt]));
	const reportedWork = new Set<string>();
	const owned = new Map(hosts.map((lane) => [lane, [] as HostedSession[]]));
	for (const lane of hosts) {
		for (const ref of lane.duty?.activity?.hostedSessions ?? []) {
			reportedWork.add(ref.id);
			const attempt = ref.attemptId ? byAttempt.get(ref.attemptId) : undefined;
			owned.get(lane)!.push({
				key: `session:${ref.attemptId ?? `${lane.reporterId}:${lane.lane}:${ref.id}`}`,
				workItem: ref,
				tool: toolName(ref.provider),
				host: lane.executor,
				startedAt: attempt?.startedAt,
				observedAt: lane.observedAt,
			});
		}
	}

	const legacyHosts = hosts.filter(
		(lane) => !lane.duty?.activity?.hostedSessions,
	);
	const unplaced: HostedSession[] = [];
	// Sessions the host report does not count yet; they never reduce its
	// unlisted-task count, so a later report that counts them is not doubled.
	const uncounted = new Set<HostedSession>();
	for (const { attempt, workItem } of live) {
		if (reportedWork.has(workItem.id)) continue;
		const source = sessionProvider(attempt);
		if (!source?.provider || source.machineName !== group.machineName) continue;
		const session: HostedSession = {
			key: `session:${attempt.id}`,
			workItem,
			tool: toolName(source.provider),
			host: source.executor,
			startedAt: attempt.startedAt,
			observedAt: attempt.heartbeatAt ?? attempt.startedAt,
		};
		const host = hosts.find((lane) =>
			lane.duty?.activity?.current.some(
				(work) => work.id === session.workItem.id,
			),
		);
		if (host) owned.get(host)!.push(session);
		else if (legacyHosts.length > 0) unplaced.push(session);
		else {
			const fallback =
				hosts.find((lane) => lane.executor === source.executor) ?? hosts[0];
			if (fallback) {
				uncounted.add(session);
				owned.get(fallback)!.push(session);
			}
		}
	}
	// Older reports list at most three task IDs and no sessions, so an
	// unlisted session may belong to any of them. It still runs on this
	// computer: show it, and count it against one host's unlisted tasks so
	// the host's leftover row does not count it again.
	for (const lane of legacyHosts) {
		const room =
			laneTaskCount(lane) - (lane.duty?.activity?.current.length ?? 0);
		if (room > 0) owned.get(lane)!.push(...unplaced.splice(0, room));
	}
	// A report that has not caught up with a session cannot count it either.
	if (unplaced.length > 0) {
		for (const session of unplaced) uncounted.add(session);
		owned.get(legacyHosts[0]!)!.push(...unplaced);
	}

	type Entry =
		| {
				kind: "lane";
				lane: DispatcherHealthReport;
				base: string;
				unmatched?: UnmatchedLaneTasks;
		  }
		| { kind: "session"; session: HostedSession; base: string };
	const entries: Entry[] = [];
	const hostName = t3Name(group.runners);
	const pushSessions = (list: readonly HostedSession[]) => {
		for (const session of list)
			entries.push({
				kind: "session",
				session,
				base:
					session.host === "t3"
						? `${hostName} · ${session.tool}`
						: session.tool,
			});
	};
	for (const lane of group.runners) {
		const base = runnerDisplayName(lane);
		const own = owned.get(lane);
		if (!own) {
			entries.push({ kind: "lane", lane, base });
			continue;
		}
		pushSessions(own);
		const count =
			laneTaskCount(lane) - own.filter((s) => !uncounted.has(s)).length;
		if (own.length === 0 && count <= 0) {
			entries.push({ kind: "lane", lane, base });
		} else if (count > 0) {
			const shown = new Set(own.map((session) => session.workItem.id));
			entries.push({
				kind: "lane",
				lane,
				base,
				unmatched: {
					current: (lane.duty?.activity?.current ?? []).filter(
						(work) => !shown.has(work.id),
					),
					count,
				},
			});
		}
	}
	// A standing agent keeps the plain name; sessions of the same tool are
	// numbered after it, then any further hosts of the same app.
	const isHost = (entry: Entry) =>
		entry.kind === "lane" && HOSTING_EXECUTORS.has(entry.lane.executor);
	const numbered = [
		...entries.filter((entry) => entry.kind === "lane" && !isHost(entry)),
		...entries
			.filter((entry) => entry.kind === "session")
			.sort(({ session: a }, { session: b }) => a.key.localeCompare(b.key)),
		...entries.filter(isHost),
	];
	const seen = new Map<string, number>();
	const names = new Map<Entry, string>();
	for (const entry of numbered) {
		const count = (seen.get(entry.base) ?? 0) + 1;
		seen.set(entry.base, count);
		names.set(
			entry,
			count === 1
				? entry.base
				: entry.kind === "session"
					? `${entry.base} · session ${count}`
					: `${entry.base} · ${count}`,
		);
	}
	return entries.map((entry) => {
		const name = names.get(entry) ?? entry.base;
		return entry.kind === "lane"
			? {
					kind: "lane",
					key: `${entry.lane.reporterId}:${entry.lane.lane}`,
					name,
					lane: entry.lane,
					...(entry.unmatched ? { unmatched: entry.unmatched } : {}),
				}
			: {
					kind: "session",
					key: entry.session.key,
					name,
					session: entry.session,
				};
	});
}

/** Agents a person works with; the background helper only keeps them running. */
export function isAgentLane(lane: DispatcherHealthReport): boolean {
	return lane.executor !== "supervisor";
}
