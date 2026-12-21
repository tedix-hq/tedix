import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import {
	DispatcherAdmissionReferenceSchema,
	MAX_REPORTED_HOSTED_SESSIONS,
	NativeProviderActivitySchema,
	ReportedHostedSessionSchema,
	type DispatcherAdmissionReference,
	type NativeProviderActivity,
	type SupervisorActivity,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import {
	processAlive,
	safeReason,
	type DispatcherHealthSource,
} from "./dispatcher-health-source";
import { UUID_RE } from "./work-identity";

const LOG_TAIL_BYTES = 256 * 1024;
const REASON_WINDOW_MS = 30 * 60 * 1000;
const REASON_EVENTS = new Set([
	"accept-failed",
	"admission-check-deferred",
	"checkout-cap-held",
	"completion-retained",
	"disk-low",
	"failed",
	"heartbeat-failed",
	"login-blocked",
	"orphan-held",
	"settlement-retained",
	"telemetry-retained",
	"skipped",
	"skipped-or-failed",
]);

function readTail(path: string): string {
	if (!existsSync(path)) return "";
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, LOG_TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		const text = buffer.toString("utf8");
		return size > length ? text.slice(text.indexOf("\n") + 1) : text;
	} finally {
		closeSync(fd);
	}
}

export function loggedAdmissionReference(row: Record<string, unknown>) {
	return DispatcherAdmissionReferenceSchema.safeParse({
		workItemId: row.itemId,
		attemptId:
			typeof row.reason === "string"
				? /^Attempt (\S+?),/.exec(row.reason)?.[1]
				: undefined,
	}).data;
}

export function logHealth(
	directory: string,
	now: number,
	lastKnownAdmissionAt?: string,
	organization?: string,
) {
	let lastAdmissionAt =
		lastKnownAdmissionAt !== undefined &&
		Number.isFinite(Date.parse(lastKnownAdmissionAt))
			? lastKnownAdmissionAt
			: null;
	let latestAdmission: DispatcherAdmissionReference | undefined;
	const reasons = new Map<string, { count: number; latest: number }>();
	for (const line of readTail(join(directory, "dispatcher.log")).split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as Record<string, unknown>;
			const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
			if (!Number.isFinite(at)) continue;
			if (
				row.event === "admitted" &&
				(!organization || row.organization === organization) &&
				(!lastAdmissionAt || at >= Date.parse(lastAdmissionAt))
			) {
				lastAdmissionAt = row.at as string;
				// Older runners saved only the timestamp; the log already has both IDs.
				latestAdmission = loggedAdmissionReference(row);
			}
			if (
				typeof row.event !== "string" ||
				!REASON_EVENTS.has(row.event) ||
				typeof row.reason !== "string" ||
				now - at > REASON_WINDOW_MS
			)
				continue;
			const cause = sharedRunnerProblem(row.reason);
			if (row.itemId && !cause) continue;
			const reason = safeReason(
				cause
					? `${cause === "server" ? "Server fault" : "Sign-in required"}: ${row.reason}`
					: row.reason,
			);
			if (!reason) continue;
			const prior = reasons.get(reason);
			reasons.set(reason, {
				count: (prior?.count ?? 0) + 1,
				latest: Math.max(prior?.latest ?? 0, at),
			});
		} catch {}
	}
	const top = [...reasons]
		.filter(
			([, reason]) =>
				!lastAdmissionAt || reason.latest > Date.parse(lastAdmissionAt),
		)
		.sort(
			([aReason, a], [bReason, b]) =>
				b.count - a.count ||
				b.latest - a.latest ||
				aReason.localeCompare(bReason),
		)[0];
	return {
		lastAdmissionAt,
		...(latestAdmission ? { latestAdmission } : {}),
		topReason:
			top && top[1].count > 1 ? { reason: top[0], count: top[1].count } : null,
	};
}

// File times come from a coarser kernel clock than Date.now() and can read
// a few milliseconds early, so a receipt written right after start still counts.
const FILE_CLOCK_SLACK_MS = 1_000;

function receiptWrittenSince(path: string, since: number): boolean {
	try {
		return !(statSync(path).mtimeMs < since - FILE_CLOCK_SLACK_MS);
	} catch {
		return false;
	}
}

export function receiptActivity(
	directory: string,
	source: DispatcherHealthSource,
	now: number,
) {
	let active = 0;
	const current: SupervisorActivity["current"] = [];
	const hostedSessions: NonNullable<SupervisorActivity["hostedSessions"]> = [];
	const waiting: SupervisorActivity["waiting"] = [];
	const latest = new Map<
		string,
		{ version: number; row: Record<string, unknown>; name: string }
	>();
	for (const name of readdirSync(directory)) {
		const match = /^([0-9a-f-]{36})-(\d+)\.json$/.exec(name);
		if (!match || !UUID_RE.test(match[1]!)) continue;
		try {
			const row = JSON.parse(
				readFileSync(join(directory, name), "utf8"),
			) as Record<string, unknown>;
			const id = match[1]!,
				version = Number(match[2]);
			if (
				row &&
				typeof row === "object" &&
				(!latest.has(id) || latest.get(id)!.version < version)
			)
				latest.set(id, { version, row, name });
		} catch {}
	}
	const startedAt = Date.parse(source.startedAt);
	for (const [id, { row, name }] of latest) {
		const phase = String(row.phase);
		const t3Run =
			typeof row.session === "string" &&
			row.session.startsWith("t3:") &&
			row.t3Turn &&
			typeof row.t3Turn === "object";
		// Preparation happens inside the runner, which rewrites the receipt;
		// one left from before this runner started is not being prepared.
		const live =
			phase === "preparing"
				? receiptWrittenSince(join(directory, name), startedAt)
				: typeof row.pid !== "number" || processAlive(row.pid);
		const parsedActivity = NativeProviderActivitySchema.safeParse(
			row.nativeActivity,
		);
		const nativeActivity: NativeProviderActivity | undefined =
			parsedActivity.success &&
			Date.parse(parsedActivity.data.observedAt) <= now + 60_000
				? parsedActivity.data
				: undefined;
		if (["admitted", "running", "settling"].includes(phase) && live) active++;
		// A finishing turn still ran with its tool, so it keeps its session.
		if (
			(((phase === "running" || phase === "settling") && live) ||
				(row.completionPending === true && row.outcome === "succeeded")) &&
			t3Run &&
			hostedSessions.length < MAX_REPORTED_HOSTED_SESSIONS
		) {
			const routing = row.routing as { modelProvider?: unknown } | undefined;
			const session = ReportedHostedSessionSchema.safeParse({
				id,
				provider: routing?.modelProvider,
				attemptId:
					typeof row.attemptId === "string" && UUID_RE.test(row.attemptId)
						? row.attemptId
						: undefined,
			});
			if (session.success) hostedSessions.push(session.data);
		}
		if (
			(["preparing", "admitted"].includes(phase) && live) ||
			(phase === "running" && (typeof row.pid === "number" || t3Run) && live) ||
			phase === "settling"
		) {
			current.push({
				id,
				phase:
					phase === "running"
						? "working"
						: phase === "settling"
							? "finishing"
							: "starting",
				...(nativeActivity ? { nativeActivity } : {}),
			});
		} else if (row.completionPending === true && row.outcome === "succeeded") {
			current.push({ id, phase: "finishing" });
		}
		const retry = Math.max(
			...[
				row.retryAt,
				row.runRetryAt,
				row.completionRetryAt,
				row.waitRetryAt,
			].map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0)),
		);
		const result = row.laneResult as { outcome?: string } | undefined;
		const reason =
			result?.outcome === "waiting_on_user" &&
			!row.waitResponseId &&
			row.waitReleasedAt === undefined
				? "reply"
				: row.admissionState === "unknown"
					? "confirmation"
					: row.completionPending === true
						? "completion"
						: row.held === true
							? "held"
							: phase === "deferred" && retry > now
								? "retry"
								: undefined;
		if (reason)
			waiting.push({
				id,
				reason,
				retryAt: retry > now ? new Date(retry).toISOString() : null,
			});
	}
	const phases = { working: 0, starting: 1, finishing: 2 };
	current.sort((a, b) => phases[a.phase] - phases[b.phase]);
	const reasons = {
		reply: 0,
		confirmation: 1,
		completion: 2,
		retry: 3,
		held: 4,
	};
	waiting.sort((a, b) => reasons[a.reason] - reasons[b.reason]);
	const last = source.lastCompleted;
	return {
		activity: {
			current: current.slice(0, 3),
			currentCount: Math.max(current.length, active),
			hostedSessions,
			waiting: waiting.slice(0, 3),
			nextCheckAt:
				typeof source.nextCheckAt === "string" &&
				Number.isFinite(Date.parse(source.nextCheckAt))
					? source.nextCheckAt
					: null,
			lastCompleted:
				last &&
				UUID_RE.test(last.id) &&
				Number.isFinite(Date.parse(last.completedAt))
					? last
					: null,
		} satisfies SupervisorActivity,
	};
}
