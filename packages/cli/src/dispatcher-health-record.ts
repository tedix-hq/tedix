import type {
	DispatcherAdmissionReference,
	DispatcherIdle,
	DispatcherReliability,
	DispatcherSkips,
	ReportedProviderPause,
	ReportedProviderStatus,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { sharedRunnerProblem } from "@tedix/api-contract/utils/runner-problem";
import {
	readSource,
	ReliabilityJournalSchema,
	safeReason,
	updateSource,
	writeSource,
	type DispatcherHealthSource,
	type DispatcherSkipObservation,
} from "./dispatcher-health-source";
import { UUID_RE } from "./work-identity";

const RELIABILITY_WINDOW_MS = 86_400_000;
/** A shorter silence cannot end a lease that was being renewed. */
const CONTACT_GAP_MS = 2 * 60_000;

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

export function recordDispatcherIdentityApprovals(
	directory: string,
	identityApprovals: Record<string, string>,
) {
	updateSource(directory, { identityApprovals }, process.pid);
}

export function recordT3Problem(directory: string, t3Problem?: string) {
	updateSource(directory, { t3Problem }, process.pid);
}

export function recordT3Name(directory: string, t3Name?: string) {
	const source = readSource(directory);
	if (source?.t3Name === t3Name) return;
	updateSource(directory, { t3Name }, process.pid);
}

export function recordDispatcherProviders(
	directory: string,
	providers: ReportedProviderStatus[],
) {
	const source = readSource(directory);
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
	const source = readSource(directory);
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

/** A bounded journal in the existing health source, independent of rotated logs. */
export function recordDispatcherReliability(
	directory: string,
	event: NonNullable<DispatcherHealthSource["reliability"]>["events"][number],
	pid = process.pid,
) {
	const source = readSource(directory);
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

export function recordDispatcherAdmissionPoll(directory: string): void {
	const at = new Date().toISOString();
	const previous = readSource(directory)?.contact;
	const gap =
		previous && Date.parse(at) - Date.parse(previous.at) > CONTACT_GAP_MS
			? { from: previous.at, to: at }
			: previous?.gap;
	updateSource(
		directory,
		{ lastSuccessfulAdmissionPassAt: at, contact: { at, gap } },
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

export function recordDispatcherCompletion(
	directory: string,
	id: string,
	at: string,
	pid = process.pid,
) {
	const previous = readSource(directory)?.lastCompleted;
	if (previous && Date.parse(previous.completedAt) >= Date.parse(at)) return;
	if (UUID_RE.test(id) && Number.isFinite(Date.parse(at)))
		updateSource(directory, { lastCompleted: { id, completedAt: at } }, pid);
}

export function recordDispatcherAdmission(
	directory: string,
	at: string,
	latestAdmission: DispatcherAdmissionReference,
	pid = process.pid,
): void {
	const source = readSource(directory);
	if (!source || source.pid !== pid || !Number.isFinite(Date.parse(at))) return;
	if (
		source.lastAdmissionAt &&
		Date.parse(source.lastAdmissionAt) >= Date.parse(at)
	)
		return;
	try {
		writeSource(directory, {
			...source,
			lastAdmissionAt: at,
			latestAdmission,
			admissionPass: { emptyPasses: 0, problem: null },
		});
	} catch {
		// An observation failure must not interrupt an admitted worker.
	}
}
