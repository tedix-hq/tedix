import type {
	WorkAttemptProjectionSchema,
	WorkRecoveryProjectionSchema,
} from "@tedix/api-contract/schemas/work-factory-projections";
import type {
	WorkMapItem,
	WorkMapSignalKind,
} from "@tedix/api-contract/schemas/work-map";
import type { z } from "zod";
import { formatCount } from "@/lib/format";
import { workActorReference } from "@/lib/work-actor";
import { readWorkAttemptTelemetry } from "@/lib/work-attempt-telemetry";

export type DashboardAttemptRow = z.infer<typeof WorkAttemptProjectionSchema>;

/** The agent behind a try, from its executor: the harness, else the executor kind. */
export function attemptAgent(attempt: {
	executorType: string;
	executorId: string | null;
	metadata: Record<string, unknown>;
	externalSessionKey?: string | null;
}): string {
	const actor = workActorReference(
		attempt.executorType,
		attempt.executorId,
		attempt.metadata,
		attempt.externalSessionKey,
	);
	return actor.harness || attempt.executorType;
}

/** A well-formed `?agent=` value, or undefined. Whether anyone ran as it is checked later. */
export function validAgentParam(value: unknown): string | undefined {
	return typeof value === "string" && /^[a-z0-9_-]{1,40}$/i.test(value)
		? value
		: undefined;
}

export function latestPerItem<
	T extends { attempt: { attemptNumber: number }; workItem: { id: string } },
>(rows: T[]): T[] {
	const latest = new Map<string, T>();
	for (const row of rows) {
		const seen = latest.get(row.workItem.id);
		if (!seen || seen.attempt.attemptNumber < row.attempt.attemptNumber)
			latest.set(row.workItem.id, row);
	}
	return [...latest.values()];
}

/** The model a runner reported for the try, then the one it was routed to. */
export function attemptModel(metadata: Record<string, unknown>): string | null {
	const telemetry = record(metadata.runnerTelemetry);
	const routing = record(metadata.routing);
	const model = [
		telemetry.model,
		routing.model,
		routing.configuredModel,
		metadata.model,
	].find((value) => typeof value === "string" && value.trim());
	const provider = [telemetry.provider, routing.provider].find(
		(value) => typeof value === "string" && value.trim(),
	);
	if (typeof model !== "string") return null;
	return typeof provider === "string" ? `${provider} / ${model}` : model;
}

/** Tokens and estimated cost the runner has reported so far, or null when unknown. */
export function attemptUsageSoFar(
	metadata: Record<string, unknown>,
): string | null {
	const { usage, costValueLabel } = readWorkAttemptTelemetry({ metadata });
	const total = usage
		? (usage.input ?? 0) + (usage.output ?? 0) + (usage.reasoning ?? 0)
		: 0;
	const parts = [
		total > 0 ? `${formatCount(total)} tokens` : null,
		costValueLabel ? `est. ${costValueLabel}` : null,
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : null;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

export function minutesBetween(startIso: string, end: number) {
	return Math.max(0, Math.round((end - Date.parse(startIso)) / 60_000));
}

function median(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2
		? sorted[middle]!
		: Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

export function ageLabel(iso: string, now: number) {
	const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours} h`;
	return `${Math.floor(hours / 24)} days`;
}

/** Compares finished share with elapsed share of the time to the target date. */
export function paceLabel(
	openedAt: string,
	target: string,
	percentDone: number,
	now: number,
): { label: string; variant: "success" | "error" | "warning" } {
	const start = Date.parse(openedAt);
	const end = Date.parse(target);
	if (now > end)
		return percentDone >= 100
			? { label: "Done", variant: "success" }
			: { label: "Past target", variant: "error" };
	const elapsed =
		end > start ? Math.round(((now - start) / (end - start)) * 100) : 100;
	return percentDone + 10 >= elapsed
		? { label: "On track", variant: "success" }
		: { label: "Behind", variant: "warning" };
}

/** Typical minutes per kind of Work, from finished tries in this scope. */
export function typicalMinutesByKind(finished: DashboardAttemptRow[]) {
	const byKind = new Map<string, number[]>();
	for (const row of finished) {
		const minutes = minutesBetween(
			row.attempt.startedAt,
			Date.parse(row.attempt.finishedAt!),
		);
		const list = byKind.get(row.workItem.workKind) ?? [];
		list.push(minutes);
		byKind.set(row.workItem.workKind, list);
	}
	const typical = new Map<string, number>();
	for (const [kind, list] of byKind) typical.set(kind, median(list));
	return typical;
}

const AGENT_NAMES: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	opencode: "OpenCode",
	devin: "Devin",
	cursor: "Cursor",
	antigravity: "Antigravity",
	t3: "T3",
	tedi: "tedi",
	human: "Person",
};

export function agentName(key: string) {
	return AGENT_NAMES[key] ?? key;
}

/** The agent of each item's latest known try; Work with none has no agent. */
export function dashboardAgents(
	rows: DashboardAttemptRow[],
	agentChoice: string | undefined,
) {
	const agentOf = new Map<string, string>();
	const latest = new Map<string, number>();
	const allAgents = new Set<string>();
	for (const row of rows) {
		const agent = attemptAgent(row.attempt);
		allAgents.add(agent);
		if ((latest.get(row.workItem.id) ?? -1) < row.attempt.attemptNumber) {
			latest.set(row.workItem.id, row.attempt.attemptNumber);
			agentOf.set(row.workItem.id, agent);
		}
	}
	if (agentChoice) allAgents.add(agentChoice);
	const agentOptions = [...allAgents].sort((a, b) =>
		agentName(a).localeCompare(agentName(b)),
	);
	return { agentOf, agentOptions };
}

const SIGNAL_LABEL: Partial<
	Record<WorkMapSignalKind | RecoverySignal, string>
> = {
	stalled: "Stalled",
	held: "Deferred",
	waiting_on_person: "Waiting on a person",
	waiting_on_agent: "Waiting on an agent",
	waiting_for_approval: "Waiting for approval",
	blocked: "Blocked",
	dependencies_blocked: "Blocked by other Work",
	latest_attempt_failed: "Last try failed",
	latest_attempt_expired: "Last try ran out of time",
	attempt_lease_elapsed: "Agent stopped reporting",
	dispatch_held: "Deferred",
};
const STUCK_MAP_SIGNALS = new Set<WorkMapSignalKind>([
	"stalled",
	"held",
	"waiting_on_person",
	"waiting_on_agent",
	"waiting_for_approval",
	"blocked",
]);
type RecoverySignal =
	| "dependencies_blocked"
	| "latest_attempt_failed"
	| "latest_attempt_expired"
	| "attempt_lease_elapsed"
	| "dispatch_held";

export type StuckWorkRow = {
	id: string;
	title: string;
	projectId: string | null;
	reasons: { label: string; detail?: string }[];
	since: string | null;
	tries: number | null;
};

export function collectStuckRows({
	openItems,
	recovery,
	tries,
	inScope,
	runningIds,
	agentMatches,
}: {
	openItems: Iterable<WorkMapItem>;
	recovery: z.infer<typeof WorkRecoveryProjectionSchema>[];
	tries: ReadonlyMap<string, number>;
	inScope: (item: { id: string; projectId: string | null }) => boolean;
	runningIds: ReadonlySet<string>;
	agentMatches: (id: string) => boolean;
}) {
	const stuck = new Map<string, StuckWorkRow>();
	const addStuck = (
		item: { id: string; title: string; projectId: string | null },
		reason: { label: string; detail?: string },
		since: string | null,
	) => {
		const row = stuck.get(item.id) ?? {
			id: item.id,
			title: item.title,
			projectId: item.projectId,
			reasons: [],
			since,
			tries: tries.get(item.id) ?? null,
		};
		if (!row.reasons.some((existing) => existing.label === reason.label))
			row.reasons.push(reason);
		if (since && (!row.since || since < row.since)) row.since = since;
		stuck.set(item.id, row);
	};
	for (const item of openItems) {
		if (!inScope(item) || runningIds.has(item.id) || !agentMatches(item.id))
			continue;
		for (const signal of item.signals)
			if (STUCK_MAP_SIGNALS.has(signal.kind))
				addStuck(
					item,
					{ label: SIGNAL_LABEL[signal.kind]!, detail: signal.reason },
					signal.since,
				);
	}
	for (const row of recovery) {
		if (!inScope(row) || runningIds.has(row.id) || !agentMatches(row.id))
			continue;
		for (const signal of row.signals)
			addStuck(
				row,
				{
					label: SIGNAL_LABEL[signal]!,
					detail:
						signal === "dispatch_held" ? row.dispatchHoldReason : undefined,
				},
				row.latestAttemptFinishedAt ?? row.sortAt,
			);
	}
	return [...stuck.values()].sort((a, b) =>
		(a.since ?? "9999").localeCompare(b.since ?? "9999"),
	);
}
