import type {
	WorkMapActor,
	WorkMapLane,
} from "@tedix/api-contract/schemas/work-map";
import { runnerProblemDetail } from "@tedix/api-contract/utils/runner-problem";
import type { WorkMapSnapshot } from "@tedix/db/queries/work-items/map";

/** The supervisor reports its own heartbeat every 20 s. */
export const SUPERVISOR_LANE = "supervisor";
/** Two missed 20 s beats plus margin: a stop shows within one minute. */
export const HEARTBEAT_DOWN_AFTER_SECONDS = 45;
export const RUNNER_DOWN_AFTER_SECONDS = 300;

type Heartbeat = WorkMapSnapshot["heartbeats"][number];

const ageSeconds = (at: string, now: number) =>
	Math.max(0, Math.floor((now - Date.parse(at)) / 1000));

export function iso(value: string | null | undefined): string | null {
	if (!value) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function principal(
	type: string | null | undefined,
	id: string | null | undefined,
): WorkMapActor | null {
	if (!type || !id) return null;
	if (
		type === "user" ||
		type === "tedi" ||
		type === "team" ||
		type === "system" ||
		type === "external_agent"
	)
		return { type, id };
	return null;
}

/** Lanes: the supervisor first, then its runners; silence is never shown as quiet. */
export function buildWorkMapLanes(
	heartbeats: readonly Heartbeat[],
	now: number,
): WorkMapLane[] {
	const byReporter = new Map<string, Heartbeat[]>();
	for (const row of heartbeats)
		byReporter.set(row.reporterId, [
			...(byReporter.get(row.reporterId) ?? []),
			row,
		]);
	const lanes: WorkMapLane[] = [];
	for (const [reporterId, rows] of byReporter) {
		const own = rows.find((row) => row.lane === SUPERVISOR_LANE);
		if (!own) continue;
		const supervisorAge = ageSeconds(own.reportedAt, now);
		const supervisorDown = supervisorAge > HEARTBEAT_DOWN_AFTER_SECONDS;
		lanes.push({
			id: `${reporterId}:${SUPERVISOR_LANE}`,
			reporterId,
			kind: "supervisor",
			executor: SUPERVISOR_LANE,
			lane: SUPERVISOR_LANE,
			state: supervisorDown ? "down" : "up",
			reason: supervisorDown
				? "No heartbeat: the supervisor may have stopped or lost its sign-in. Check the machine and run tedix auth status."
				: "Heartbeat is fresh.",
			reportedAt: iso(own.reportedAt),
			ageSeconds: supervisorAge,
			downAfterSeconds: HEARTBEAT_DOWN_AFTER_SECONDS,
			heartbeat: true,
		});
		for (const row of rows) {
			if (row.lane === SUPERVISOR_LANE) continue;
			const age = ageSeconds(row.reportedAt, now);
			const duty = row.lane.startsWith("task-");
			const problem =
				row.topReason && row.topReasonCount
					? ` Last problem: ${runnerProblemDetail(row.topReason)} (${row.topReasonCount}× in 30 min).`
					: row.duty?.lastProblem
						? ` Last problem: ${runnerProblemDetail(row.duty.lastProblem)}`
						: "";
			// A runner reported by the supervisor's own sweep: it cannot be fresher
			// than the supervisor, and its last report is old news once that stops.
			const state: WorkMapLane["state"] = supervisorDown
				? "unknown"
				: age > RUNNER_DOWN_AFTER_SECONDS
					? "down"
					: !row.running && !duty
						? "stopped"
						: duty && row.duty?.state === "failed"
							? "stopped"
							: "up";
			lanes.push({
				id: `${reporterId}:${row.executor}:${row.lane}`,
				reporterId,
				kind: duty ? "duty" : "runner",
				executor: row.executor,
				lane: row.lane,
				state,
				reason:
					(state === "unknown"
						? "The supervisor is down and cannot report on this runner."
						: state === "down"
							? "No report for this runner."
							: state === "stopped"
								? duty
									? "The last run failed."
									: "The runner process is not running; the supervisor restarts it on its next pass."
								: row.duty?.activity
									? `${row.duty.activity.currentCount} running.`
									: "Reported.") + problem,
				reportedAt: iso(row.reportedAt),
				ageSeconds: age,
				downAfterSeconds: RUNNER_DOWN_AFTER_SECONDS,
				heartbeat: true,
			});
		}
	}
	const rank = { down: 0, unknown: 1, stopped: 2, late: 3, up: 4 } as const;
	return lanes.sort(
		(a, b) =>
			rank[a.state] - rank[b.state] ||
			(a.kind === "supervisor" ? -1 : 0) - (b.kind === "supervisor" ? -1 : 0) ||
			a.id.localeCompare(b.id),
	);
}
