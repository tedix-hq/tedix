import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import * as z from "zod";
import {
	DispatcherSkipsSchema,
	HostAppNameSchema,
	type DispatcherSkips,
	MAX_REPORTED_HOSTED_SESSIONS,
	NativeProviderActivitySchema,
	type NativeProviderActivity,
	ReportedHostedSessionSchema,
	ReportedProviderStatusSchema,
	ReportedProviderPauseSchema,
	type ReportedProviderPause,
	type ReportedProviderStatus,
	type SupervisorActivity,
	type SupervisorDutyHealth,
	type DispatcherReliability,
	type DispatcherIdle,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { runnerPlanUsage } from "./lane-budget";
import type { ExecutorBudgets } from "./scheduler-pacing";
import { CLI_VERSION } from "./shared";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import { UUID_RE } from "./work-identity";
import {
	readDutyStatuses,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";

const SOURCE_FILE = "health-source.json";
const RELIABILITY_WINDOW_MS = 86_400_000;
const ReliabilityJournalSchema = z.object({
	coverageStartedAt: z.iso.datetime(),
	events: z
		.array(
			z.object({
				id: z.string().min(1).max(300),
				runner: z.string().min(1).max(64),
				kind: z.enum(["held", "supervisor_kill"]),
				at: z.iso.datetime(),
				workItemId: z.string().max(300).optional(),
			}),
		)
		.max(10_000),
});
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

export interface DispatcherHealthSource {
	version: 1;
	workspace: string;
	organization: string;
	executor: string;
	pid: number;
	startedAt: string;
	/** The CLI version this dispatcher process runs. */
	cliVersion?: string;
	/** Older runners have no handler for a cooperative restart. */
	restartSignal?: "SIGUSR2";
	lastAdmissionAt?: string;
	nextCheckAt?: string;
	lastCompleted?: { id: string; completedAt: string };
	reliability?: z.infer<typeof ReliabilityJournalSchema>;
	idle?: DispatcherIdle;
	skips?: DispatcherSkips;
	appliedRoutingRevision?: number;
	/** The skill this runner reads as its standing rules, once it has read it. */
	rulesSkillId?: string;
	/** Why the rules skill admits no Work now; absent while it is active. */
	rulesProblem?: string;
	t3Problem?: string;
	/** The T3 app's own name, from its native integration. */
	t3Name?: string;
	identityApprovals?: Record<string, string>;
	providers?: ReportedProviderStatus[];
	providerPauses?: ReportedProviderPause[];
	lastSuccessfulAdmissionPassAt?: string;
	dispatcherHoldReason?: string | null;
	admissionPass?: {
		emptyPasses: number;
		problem: string | null;
		since?: string;
		cause?: string;
	};
}

export interface LocalDispatcherHealth {
	workspace: string;
	organization: string;
	reporterId: string;
	executor: string;
	lane: string;
	running: boolean;
	observedAt: string;
	lastAdmissionAt: string | null;
	topReason: { reason: string; count: number } | null;
	duty?: SupervisorDutyHealth;
	cliVersion?: string;
	/** The name a tedi uses for this machine. */
	machineName?: string;
	/** The machine tools this machine accepts for this organization. */
	machineTools?: string[];
	/** The skill this runner reads as its standing rules on every pass. */
	rulesSkillId?: string;
}

function selector(scope: string[], name: string): string {
	const index = scope.indexOf(name);
	if (index < 0 || !scope[index + 1]) throw new Error(`Missing ${name}`);
	return scope[index + 1]!;
}

export function writeDispatcherHealthSource(
	directory: string,
	options: {
		scope: string[];
		executor: string;
	},
	pid = process.pid,
	startedAt = new Date().toISOString(),
	cliVersion = CLI_VERSION,
): void {
	const path = join(directory, SOURCE_FILE);
	const previous = readSource(path);
	const source: DispatcherHealthSource = {
		version: 1,
		workspace: selector(options.scope, "--workspace"),
		organization: selector(options.scope, "--organization"),
		executor: options.executor,
		pid,
		startedAt,
		cliVersion,
		restartSignal: "SIGUSR2",
		reliability: { coverageStartedAt: startedAt, events: [] },
	};
	if (
		previous?.workspace === source.workspace &&
		previous.organization === source.organization &&
		previous.executor === source.executor
	) {
		source.lastAdmissionAt = previous.lastAdmissionAt;
		source.lastCompleted = previous.lastCompleted;
		source.providerPauses = previous.providerPauses;
		source.identityApprovals = previous.identityApprovals;
		// A restarted runner stays a declared user of its rules skill.
		source.rulesSkillId = previous.rulesSkillId;
		const journal = ReliabilityJournalSchema.safeParse(previous.reliability);
		if (journal.success) source.reliability = journal.data;
	}
	writeFileSync(`${path}.tmp`, JSON.stringify(source), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

export interface DispatcherSkipObservation {
	workItemId: string;
	version: number;
	reason: string;
	since: string;
	repeated: boolean;
	retryAt?: string;
}

const SKIP_RETRY_AT_RE =
	/(?:Recheck at|Waits for its start date,|(?:backoff|near-limit|rate limit[^.,;]*|at its limit[^.,;]*) until)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

function normalizeRetryAt(
	value: string | number | null | undefined,
): string | undefined {
	if (typeof value === "number") {
		return Number.isFinite(value) && value > 0
			? new Date(value).toISOString()
			: undefined;
	}
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
	}
	return undefined;
}

function extractSkipRetryAt(rawReason: string): string | undefined {
	const match = SKIP_RETRY_AT_RE.exec(rawReason);
	return match?.[1] ? normalizeRetryAt(match[1]) : undefined;
}

// A hold reason can carry a fresh measurement each pass, such as
// "Available memory 23.8 GiB is below …", so repeats compare without numbers.
function skipReasonShape(reason: string): string {
	return reason.replace(/\d+(?:\.\d+)?/g, "#");
}

export function observeDispatcherSkip(
	item: { id: string; version: number },
	rawReason: string,
	at: string,
	previous?: DispatcherSkipObservation,
	explicitRetryAt?: string | number | null,
): DispatcherSkipObservation {
	const reason = safeReason(rawReason);
	const retryAt =
		extractSkipRetryAt(rawReason) ?? normalizeRetryAt(explicitRetryAt);
	const repeated =
		previous !== undefined &&
		previous.version === item.version &&
		skipReasonShape(previous.reason) === skipReasonShape(reason);
	return {
		workItemId: item.id,
		version: item.version,
		reason,
		since: repeated ? previous.since : at,
		repeated,
		...(retryAt ? { retryAt } : {}),
	};
}

export function recordDispatcherSkips(
	directory: string,
	observedAt: string,
	skips: Iterable<DispatcherSkipObservation>,
) {
	const entries: DispatcherSkips["entries"] = [];
	let total = 0;
	for (const { workItemId, reason, since, repeated, retryAt } of skips) {
		if (!repeated || !reason || !UUID_RE.test(workItemId)) continue;
		total++;
		if (entries.length < 20) {
			entries.push({
				workItemId,
				reason,
				since,
				...(retryAt ? { retryAt } : {}),
			});
		}
	}
	updateSource(
		directory,
		{ skips: { observedAt, entries, total } },
		process.pid,
	);
}

/**
 * Declares which skill this runner depends on for its rules, and whether that
 * skill lets it admit Work. The health report carries both to Tedix.
 */
export function recordDispatcherRules(
	directory: string,
	rules: { skillId?: string; problem?: string },
) {
	updateSource(
		directory,
		{
			...(rules.skillId && UUID_RE.test(rules.skillId)
				? { rulesSkillId: rules.skillId }
				: {}),
			rulesProblem: rules.problem,
		},
		process.pid,
	);
}

export function recordDispatcherRoutingRevision(
	directory: string,
	appliedRoutingRevision: number,
) {
	updateSource(directory, { appliedRoutingRevision }, process.pid);
}

export function readDispatcherIdentityApprovals(directory: string) {
	return readSource(join(directory, SOURCE_FILE))?.identityApprovals ?? {};
}

export function recordDispatcherIdentityApprovals(
	directory: string,
	identityApprovals: Record<string, string>,
) {
	updateSource(directory, { identityApprovals }, process.pid);
}

/** Read sibling availability without scanning their logs or run receipts. */
export function peerDispatcherIdentityApprovals(
	directory: string,
	scope: string[],
): Record<string, string> {
	const root = join(directory, "..");
	if (basename(root) !== "dispatchers") return {};
	const workspace = selector(scope, "--workspace");
	const organization = selector(scope, "--organization");
	const blocked: Record<string, string> = {};
	for (const name of readdirSync(root)) {
		if (name === basename(directory)) continue;
		const source = readSource(join(root, name, SOURCE_FILE));
		if (
			source?.identityApprovals &&
			source.workspace === workspace &&
			source.organization === organization &&
			processAlive(source.pid)
		)
			Object.assign(blocked, source.identityApprovals);
	}
	return blocked;
}

export function recordT3Problem(directory: string, t3Problem?: string) {
	updateSource(directory, { t3Problem }, process.pid);
}

export function recordT3Name(directory: string, t3Name?: string) {
	const source = readSource(join(directory, SOURCE_FILE));
	if (source?.t3Name === t3Name) return;
	updateSource(directory, { t3Name }, process.pid);
}

export function recordDispatcherProviders(
	directory: string,
	providers: ReportedProviderStatus[],
) {
	const source = readSource(join(directory, SOURCE_FILE));
	if (!source || source.pid !== process.pid) return;
	const pauses = new Map<string, ReportedProviderPause>();
	for (const pause of [
		...(Array.isArray(source.providerPauses) ? source.providerPauses : []),
		...providers.flatMap((provider) => {
			if (
				!provider.backoffStartedAt ||
				!provider.backoffUntil ||
				!provider.backoffKind
			)
				return [];
			return [
				{
					provider: provider.name,
					executor: provider.executor,
					kind: provider.backoffKind,
					startedAt: provider.backoffStartedAt,
					until: provider.backoffUntil,
				},
			];
		}),
	]) {
		pauses.set(
			JSON.stringify([pause.provider, pause.executor, pause.startedAt]),
			pause,
		);
	}
	const providerPauses = [...pauses.values()]
		.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
		.slice(0, 30);
	updateSource(
		directory,
		{ providers: providers.slice(0, 32), providerPauses },
		process.pid,
	);
}

export function recordDispatcherHold(directory: string, reason: string | null) {
	updateSource(
		directory,
		{ dispatcherHoldReason: reason ? safeReason(reason) : null },
		process.pid,
	);
}

export function recordDispatcherIdle(directory: string, idle: DispatcherIdle) {
	updateSource(directory, { idle }, process.pid);
}

/** Error observations include deferred retries, not only fresh start failures. */
export function recordDispatcherAdmissionPass(
	directory: string,
	pass: { admitted: number; errors: Iterable<string>; complete: boolean },
	pid = process.pid,
) {
	const source = readSource(join(directory, SOURCE_FILE));
	if (!source || source.pid !== pid) return;
	const reasons = new Map<string, number>();
	for (const error of pass.errors) {
		const cause = sharedRunnerProblem(error);
		const reason = safeReason(
			cause
				? `${cause === "server" ? "Server fault" : "Sign-in required"}: ${error}`
				: error,
		);
		if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
	}
	if (!pass.admitted && !reasons.size && !pass.complete) return;
	const top = [...reasons].sort((a, b) => b[1] - a[1])[0];
	const cause = top ? (sharedRunnerProblem(top[0]) ?? top[0]) : undefined;
	const sameCause = source.admissionPass?.cause === cause;
	const emptyPasses =
		pass.admitted || !reasons.size
			? 0
			: (sameCause ? (source.admissionPass?.emptyPasses ?? 0) : 0) + 1;
	updateSource(
		directory,
		{
			admissionPass: {
				emptyPasses,
				...(emptyPasses
					? {
							cause,
							since:
								(sameCause ? source.admissionPass?.since : undefined) ??
								new Date().toISOString(),
						}
					: {}),
				problem:
					emptyPasses >= 3 && top
						? `No Work admitted for at least 3 consecutive passes with errors: ${top[0]}`.slice(
								0,
								500,
							)
						: null,
			},
		},
		pid,
	);
}

export function dispatcherAdmissionProblem(directory: string, pid: number) {
	const source = readSource(join(directory, SOURCE_FILE));
	if (source?.pid !== pid) return;
	return source.admissionPass?.problem;
}

/** A bounded journal in the existing health source, independent of rotated logs. */
export function recordDispatcherReliability(
	directory: string,
	event: z.infer<typeof ReliabilityJournalSchema>["events"][number],
	pid = process.pid,
) {
	const source = readSource(join(directory, SOURCE_FILE));
	const parsed = ReliabilityJournalSchema.safeParse(source?.reliability);
	if (!source || source.pid !== pid || !parsed.success) return;
	const at = Date.parse(event.at);
	const events = parsed.data.events.filter(
		(row) => Date.parse(row.at) >= at - RELIABILITY_WINDOW_MS,
	);
	if (events.some((row) => row.id === event.id && row.kind === event.kind))
		return;
	events.push(event);
	events.sort((a, b) => a.at.localeCompare(b.at));
	const dropped = events.length > 10_000;
	const retained = events.slice(-10_000);
	updateSource(
		directory,
		{
			reliability: {
				coverageStartedAt: dropped
					? retained[0]!.at
					: parsed.data.coverageStartedAt,
				events: retained,
			},
		},
		pid,
	);
}

export function dispatcherReliability(
	source: DispatcherHealthSource,
	now: number,
): DispatcherReliability | undefined {
	const parsed = ReliabilityJournalSchema.safeParse(source.reliability);
	if (!parsed.success || Date.parse(parsed.data.coverageStartedAt) > now)
		return;
	const runners = new Map<
		string,
		{ runner: string; held: number; supervisorKills: number }
	>();
	for (const event of parsed.data.events) {
		const at = Date.parse(event.at);
		if (at < now - RELIABILITY_WINDOW_MS || at > now) continue;
		const row = runners.get(event.runner) ?? {
			runner: event.runner,
			held: 0,
			supervisorKills: 0,
		};
		if (event.kind === "held") row.held++;
		else row.supervisorKills++;
		runners.set(event.runner, row);
	}
	const recentKills = parsed.data.events
		.filter((event) => {
			const at = Date.parse(event.at);
			return (
				event.kind === "supervisor_kill" &&
				at >= now - RELIABILITY_WINDOW_MS &&
				at <= now
			);
		})
		.slice(-20)
		.map((event) => ({
			at: event.at,
			runner: event.runner,
			attemptId: event.id,
			...(event.workItemId && UUID_RE.test(event.workItemId)
				? { workItemId: event.workItemId }
				: {}),
		}));
	return {
		coverageStartedAt: parsed.data.coverageStartedAt,
		windowStartedAt: new Date(now - RELIABILITY_WINDOW_MS).toISOString(),
		observedAt: new Date(now).toISOString(),
		runners: [...runners.values()],
		...(recentKills.length ? { recentKills } : {}),
	};
}

function updateSource(
	directory: string,
	patch: Partial<DispatcherHealthSource>,
	pid: number,
) {
	const path = join(directory, SOURCE_FILE);
	const source = readSource(path);
	if (!source || source.pid !== pid) return;
	try {
		writeFileSync(`${path}.tmp`, JSON.stringify({ ...source, ...patch }), {
			mode: 0o600,
		});
		renameSync(`${path}.tmp`, path);
	} catch {
		// Reporting must not change execution or its recovery decisions.
	}
}

export function recordDispatcherAdmissionPoll(directory: string): void {
	updateSource(
		directory,
		{ lastSuccessfulAdmissionPassAt: new Date().toISOString() },
		process.pid,
	);
}

export function recordDispatcherNextCheck(
	directory: string,
	at: string,
	pid = process.pid,
) {
	if (Number.isFinite(Date.parse(at)))
		updateSource(directory, { nextCheckAt: at }, pid);
}

/** When dispatcher process `pid` scheduled its next pass; undefined before its first pass. */
export function dispatcherNextCheckAt(
	directory: string,
	pid: number,
): number | undefined {
	const source = readSource(join(directory, SOURCE_FILE));
	if (source?.pid !== pid || !source.nextCheckAt) return;
	const at = Date.parse(source.nextCheckAt);
	return Number.isFinite(at) ? at : undefined;
}

/** The CLI version dispatcher process `pid` runs; undefined before it serves or when its CLI predates the field. */
export function dispatcherCliVersion(
	directory: string,
	pid: number,
): string | undefined {
	const source = readSource(join(directory, SOURCE_FILE));
	if (source?.pid !== pid || typeof source.cliVersion !== "string") return;
	return source.cliVersion;
}

export function dispatcherRestartSignal(directory: string, pid: number) {
	const source = readSource(join(directory, SOURCE_FILE));
	return source?.pid === pid && source.restartSignal === "SIGUSR2"
		? "SIGUSR2"
		: "SIGTERM";
}

export function recordDispatcherCompletion(
	directory: string,
	id: string,
	at: string,
	pid = process.pid,
) {
	const previous = readSource(join(directory, SOURCE_FILE))?.lastCompleted;
	if (previous && Date.parse(previous.completedAt) >= Date.parse(at)) return;
	if (UUID_RE.test(id) && Number.isFinite(Date.parse(at)))
		updateSource(directory, { lastCompleted: { id, completedAt: at } }, pid);
}

function readSource(path: string): DispatcherHealthSource | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return validSource(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function recordDispatcherAdmission(
	directory: string,
	at: string,
	pid = process.pid,
): void {
	const path = join(directory, SOURCE_FILE);
	const source = readSource(path);
	if (!source || source.pid !== pid || !Number.isFinite(Date.parse(at))) return;
	if (
		source.lastAdmissionAt &&
		Date.parse(source.lastAdmissionAt) >= Date.parse(at)
	)
		return;
	try {
		writeFileSync(
			`${path}.tmp`,
			JSON.stringify({
				...source,
				lastAdmissionAt: at,
				admissionPass: { emptyPasses: 0, problem: null },
			}),
			{
				mode: 0o600,
			},
		);
		renameSync(`${path}.tmp`, path);
	} catch {
		// An observation failure must not interrupt an admitted worker.
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function validSource(value: unknown): value is DispatcherHealthSource {
	if (!value || typeof value !== "object") return false;
	const row = value as Record<string, unknown>;
	return (
		row.version === 1 &&
		typeof row.workspace === "string" &&
		row.workspace.length > 0 &&
		typeof row.organization === "string" &&
		row.organization.length > 0 &&
		typeof row.executor === "string" &&
		row.executor.length > 0 &&
		Number.isSafeInteger(row.pid) &&
		Number(row.pid) > 0 &&
		typeof row.startedAt === "string" &&
		Number.isFinite(Date.parse(row.startedAt)) &&
		(row.lastAdmissionAt === undefined ||
			(typeof row.lastAdmissionAt === "string" &&
				Number.isFinite(Date.parse(row.lastAdmissionAt))))
	);
}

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

function safeReason(reason: string): string {
	return reason
		.replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<uuid>")
		.replace(
			/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
			"<time>",
		)
		.replace(/(?:\/Users|\/home|\/tmp|\/var\/folders)\/[^\s,;]+/g, "<path>")
		.replace(/\b[a-z][a-z0-9._-]*:[a-z0-9._:-]{6,}\b/gi, "<session>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 500);
}

function logHealth(
	directory: string,
	now: number,
	lastKnownAdmissionAt?: string,
) {
	let lastAdmissionAt: string | null = lastKnownAdmissionAt ?? null;
	const reasons = new Map<string, { count: number; latest: number }>();
	for (const line of readTail(join(directory, "dispatcher.log")).split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line) as Record<string, unknown>;
			const at = typeof row.at === "string" ? Date.parse(row.at) : Number.NaN;
			if (!Number.isFinite(at)) continue;
			if (
				row.event === "admitted" &&
				(!lastAdmissionAt || at > Date.parse(lastAdmissionAt))
			)
				lastAdmissionAt = row.at as string;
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

function receiptActivity(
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

export function supervisorTaskLaneId(id: string): string {
	return `task-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
}

export function dispatcherReporterId(env: NodeJS.ProcessEnv): string {
	const root = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"dispatchers",
	);
	return createHash("sha256")
		.update(`${hostname()}:${root}`)
		.digest("hex")
		.slice(0, 32);
}

export function supervisorDutyHealth(
	row: SupervisorDutyStatus,
	now: number,
): SupervisorDutyHealth {
	return {
		id: row.id,
		kind: row.kind,
		state: row.state,
		observedAt: row.observedAt,
		lastRunAt: row.lastRunAt,
		lastExitAt: row.lastExitAt,
		lastExitCode: row.lastExitCode,
		lastExecutor: row.lastExecutor,
		retryAt: row.retryAt,
		lastProblem: row.lastProblem,
		problemSince: row.problemSince ?? null,
		recentRestarts: row.restarts
			.filter((at) => at <= now && now - at < 3_600_000)
			.slice(-20)
			.map((at) => new Date(at).toISOString()),
		restartsLastHour: row.restarts.filter(
			(at) => at <= now && now - at < 3_600_000,
		).length,
	};
}

export function collectDispatcherHealth(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
	/** Who this machine is to a tedi; the reporter passes it with each report. */
	machine?: {
		machineName: string;
		machineTools: string[];
		serving?: { workspace: string; organization: string };
	},
	previous?: ReadonlyMap<string, LocalDispatcherHealth>,
): LocalDispatcherHealth[] {
	const root = join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"dispatchers",
	);
	const reporterId = dispatcherReporterId(env);
	const observedAt = new Date(now).toISOString();
	const reports: LocalDispatcherHealth[] = [];
	const activities = new Map<string, SupervisorActivity>();
	const reliability = new Map<string, DispatcherReliability>();
	const idle = new Map<string, DispatcherIdle>();
	const skips = new Map<string, DispatcherSkips>();
	const providersByLane = new Map<string, ReportedProviderStatus[]>();
	const hostAppNames = new Map<string, string>();
	const holds = new Map<string, string | null>();
	const routingRevisions = new Map<string, number>();
	const pausesByLane = new Map<string, ReportedProviderPause[]>();
	const planUsageByLane = new Map<
		string,
		NonNullable<SupervisorDutyHealth["planUsage"]>
	>();
	const problemStarts = new Map<string, string>();
	for (const name of existsSync(root) ? readdirSync(root) : []) {
		const directory = join(root, name);
		try {
			const source = readSource(join(directory, SOURCE_FILE));
			if (!source) continue;
			const running = processAlive(source.pid);
			const pauses = z
				.array(ReportedProviderPauseSchema)
				.max(30)
				.safeParse(source.providerPauses);
			if (pauses.success && pauses.data.length)
				pausesByLane.set(name, pauses.data);
			const prior = previous?.get(name);
			const revision = source.appliedRoutingRevision;
			if (
				typeof revision === "number" &&
				Number.isSafeInteger(revision) &&
				revision >= 0
			)
				routingRevisions.set(name, revision);
			if (
				running &&
				(source.dispatcherHoldReason === null ||
					typeof source.dispatcherHoldReason === "string")
			)
				holds.set(name, source.dispatcherHoldReason);
			if (running) {
				try {
					const budgets = JSON.parse(
						readFileSync(join(directory, "budgets.state"), "utf8"),
					) as ExecutorBudgets;
					const planUsage = Object.fromEntries(
						Object.entries(budgets).flatMap(([executor, budget]) => {
							const reading =
								budget?.nativePlanUsage ?? runnerPlanUsage(budget);
							return reading ? [[executor, reading] as const] : [];
						}),
					);
					if (Object.keys(planUsage).length)
						planUsageByLane.set(name, planUsage);
				} catch {
					/* The dispatcher may not have sampled usage yet. */
				}
			}
			if (source.admissionPass?.since)
				problemStarts.set(name, source.admissionPass.since);
			// Live changes use the existing bounded snapshot for receipt and log history.
			// The regular full report still refreshes these legacy projections.
			const log = prior ?? logHealth(directory, now, source.lastAdmissionAt);
			const activity =
				prior?.duty?.activity ??
				(!prior ? receiptActivity(directory, source, now).activity : undefined);
			if (activity) activities.set(name, activity);
			const counts = dispatcherReliability(source, now);
			if (counts) reliability.set(name, counts);
			if (source.idle) idle.set(name, source.idle);
			const skipped = DispatcherSkipsSchema.safeParse(source.skips);
			if (running && skipped.success) skips.set(name, skipped.data);
			if (running && Array.isArray(source.providers)) {
				const parsed = z
					.array(ReportedProviderStatusSchema)
					.max(32)
					.safeParse(source.providers);
				if (parsed.success && parsed.data.length > 0)
					providersByLane.set(name, parsed.data);
			}
			const hostAppName = HostAppNameSchema.safeParse(source.t3Name);
			if (running && hostAppName.success)
				hostAppNames.set(name, hostAppName.data);
			const identityReason = Object.values(source.identityApprovals ?? {})[0];
			reports.push({
				workspace: source.workspace,
				organization: source.organization,
				reporterId,
				executor: source.executor,
				lane: basename(directory),
				cliVersion: source.cliVersion,
				running,
				observedAt,
				lastAdmissionAt:
					!log.lastAdmissionAt ||
					(source.lastAdmissionAt &&
						Date.parse(source.lastAdmissionAt) >
							Date.parse(log.lastAdmissionAt))
						? (source.lastAdmissionAt ?? null)
						: log.lastAdmissionAt,
				// A rules skill that admits nothing outranks any per-item reason.
				topReason:
					running && typeof identityReason === "string"
						? { reason: safeReason(identityReason), count: 1 }
						: running && typeof source.rulesProblem === "string"
							? { reason: source.rulesProblem.slice(0, 500), count: 1 }
							: running && source.admissionPass?.problem
								? { reason: source.admissionPass.problem, count: 1 }
								: log.topReason,
				...(typeof source.rulesSkillId === "string" &&
				UUID_RE.test(source.rulesSkillId)
					? { rulesSkillId: source.rulesSkillId }
					: {}),
			});
		} catch {}
	}
	try {
		for (const row of readDutyStatuses(env)) {
			const duty = supervisorDutyHealth(row, now);
			if (row.kind === "service") {
				const report = reports.find(
					(entry) =>
						entry.lane === row.id &&
						entry.organization === row.organization &&
						entry.workspace === row.workspace,
				);
				if (report)
					report.duty = {
						...duty,
						...(problemStarts.has(row.id)
							? { problemSince: problemStarts.get(row.id) }
							: {}),
						activity: activities.get(row.id),
						dispatcherHoldReason: holds.get(row.id),
						providerPauses: pausesByLane.get(row.id),
						reliability: reliability.get(row.id),
						idle: idle.get(row.id),
						skips: skips.get(row.id),
						appliedRoutingRevision: routingRevisions.get(row.id),
						planUsage: planUsageByLane.get(row.id),
						...(providersByLane.has(row.id)
							? { providers: providersByLane.get(row.id) }
							: {}),
						...(hostAppNames.has(row.id)
							? { hostAppName: hostAppNames.get(row.id) }
							: {}),
					};
			} else {
				reports.push({
					workspace: row.workspace,
					organization: row.organization,
					reporterId,
					executor: row.lastExecutor ?? row.executor,
					lane: supervisorTaskLaneId(row.id),
					running: row.state === "running",
					observedAt: row.observedAt,
					lastAdmissionAt: null,
					topReason: null,
					duty,
				});
			}
		}
	} catch {
		// Missing duty history must not suppress the independent dispatcher observations.
	}
	for (const report of reports) {
		const revision = routingRevisions.get(report.lane);
		if (
			!report.duty &&
			(revision !== undefined ||
				(report.running &&
					(holds.has(report.lane) || providersByLane.has(report.lane))))
		) {
			report.duty = {
				id: report.lane,
				kind: "service",
				state: report.running ? "running" : "stopped",
				observedAt,
				lastRunAt: null,
				lastExitAt: null,
				lastExitCode: null,
				lastExecutor: report.executor,
				restartsLastHour: 0,
				retryAt: null,
				lastProblem: null,
				appliedRoutingRevision: revision,
				dispatcherHoldReason: holds.get(report.lane),
				providers: providersByLane.get(report.lane),
				providerPauses: pausesByLane.get(report.lane),
			};
		}
		if (!machine) continue;
		report.machineName = machine.machineName;
		// Only the organization whose runner answers the calls is offered them.
		report.machineTools =
			machine.serving?.organization === report.organization &&
			machine.serving.workspace === report.workspace
				? machine.machineTools
				: [];
	}
	return reports.sort(
		(a, b) =>
			a.organization.localeCompare(b.organization) ||
			a.executor.localeCompare(b.executor) ||
			a.lane.localeCompare(b.lane),
	);
}

/**
 * The supervisor's own heartbeat, one row per organization it serves. Tedix
 * OS shows the supervisor as down when these stop, which is also what a
 * failed sign-in looks like from outside.
 */
export function collectSupervisorBeats(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
): LocalDispatcherHealth[] {
	const reporterId = dispatcherReporterId(env);
	const observedAt = new Date(now).toISOString();
	const scopes = new Map<string, { workspace: string; organization: string }>();
	for (const report of collectDispatcherHealth(env, now))
		scopes.set(`${report.organization}\0${report.workspace}`, report);
	return [...scopes.values()].map(({ workspace, organization }) => ({
		workspace,
		organization,
		reporterId,
		executor: "supervisor",
		lane: "supervisor",
		running: true,
		observedAt,
		lastAdmissionAt: null,
		topReason: null,
	}));
}
