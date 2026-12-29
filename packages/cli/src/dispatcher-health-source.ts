import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as z from "zod";
import type {
	DispatcherAdmissionReference,
	DispatcherIdle,
	DispatcherSkips,
	ReportedProviderPause,
	ReportedProviderStatus,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { CLI_VERSION } from "./shared";

const SOURCE_FILE = "health-source.json";
export const ReliabilityJournalSchema = z.object({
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

export interface DispatcherHealthSource {
	version: 1;
	workspace: string;
	organization: string;
	executor: string;
	pid: number;
	startedAt: string;
	/** The CLI version this dispatcher process runs. */
	cliVersion: string;
	/**
	 * Read by supervisors before 0.45.956, which stop a runner without it at
	 * once instead of letting its active runs finish. A supervisor starts its
	 * runners from the updated CLI file, so it can be older than they are.
	 */
	restartSignal?: "SIGUSR2";
	lastAdmissionAt?: string;
	latestAdmission?: DispatcherAdmissionReference;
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
	/** Last contact with Tedix and the last gap before it; kept over restarts. */
	contact?: { at: string; gap?: { from: string; to: string } };
	dispatcherHoldReason?: string | null;
	admissionPass?: {
		emptyPasses: number;
		problem: string | null;
		since?: string;
		cause?: string;
	};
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
	const previous = readSource(directory);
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
		source.latestAdmission = previous.latestAdmission;
		source.lastCompleted = previous.lastCompleted;
		source.contact = previous.contact;
		source.providerPauses = previous.providerPauses;
		source.identityApprovals = previous.identityApprovals;
		// A restarted runner stays a declared user of its rules skill.
		source.rulesSkillId = previous.rulesSkillId;
		const journal = ReliabilityJournalSchema.safeParse(previous.reliability);
		if (journal.success) source.reliability = journal.data;
	}
	writeSource(directory, source);
}

export function writeSource(directory: string, source: DispatcherHealthSource) {
	const path = join(directory, SOURCE_FILE);
	writeFileSync(`${path}.tmp`, JSON.stringify(source), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
}

export function readSource(
	directory: string,
): DispatcherHealthSource | undefined {
	try {
		const value: unknown = JSON.parse(
			readFileSync(join(directory, SOURCE_FILE), "utf8"),
		);
		return validSource(value) ? value : undefined;
	} catch {
		return undefined;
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

export function updateSource(
	directory: string,
	patch: Partial<DispatcherHealthSource>,
	pid: number,
) {
	const source = readSource(directory);
	if (!source || source.pid !== pid) return;
	try {
		writeSource(directory, { ...source, ...patch });
	} catch {
		// Reporting must not change execution or its recovery decisions.
	}
}

export function readDispatcherIdentityApprovals(directory: string) {
	return readSource(directory)?.identityApprovals ?? {};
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
		const source = readSource(join(root, name));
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

export function dispatcherAdmissionProblem(directory: string, pid: number) {
	const source = readSource(directory);
	if (source?.pid !== pid) return;
	return source.admissionPass?.problem;
}

/** When dispatcher process `pid` scheduled its next pass; undefined before its first pass. */
export function dispatcherNextCheckAt(
	directory: string,
	pid: number,
): number | undefined {
	const source = readSource(directory);
	if (source?.pid !== pid || !source.nextCheckAt) return;
	const at = Date.parse(source.nextCheckAt);
	return Number.isFinite(at) ? at : undefined;
}

/** The CLI version dispatcher process `pid` runs; undefined before it serves. */
export function dispatcherCliVersion(
	directory: string,
	pid: number,
): string | undefined {
	const source = readSource(directory);
	return source?.pid === pid ? source.cliVersion : undefined;
}

/**
 * SIGUSR2 lets active runs finish, but ends a process that does not serve yet.
 * The saved `restartSignal` is not consulted: runners from 0.45.956 handle
 * SIGUSR2 without writing it.
 */
export function dispatcherRestartSignal(directory: string, pid: number) {
	return readSource(directory)?.pid === pid ? "SIGUSR2" : "SIGTERM";
}

export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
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

export function safeReason(reason: string): string {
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
