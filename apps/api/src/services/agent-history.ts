import type { readAgentScorecardHistory } from "@tedix/db/queries/work-items/agent-scorecard";
import { AgentHistorySchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { RepositoryEventSchema } from "@tedix/api-contract/schemas/repository-observer";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type * as z from "zod";

type Facts = Awaited<ReturnType<typeof readAgentScorecardHistory>>;
type History = z.infer<typeof AgentHistorySchema>;
type Row = History["windows"][number]["rows"][number];
const DAY = 86_400_000;
const number = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;

function scorecardAttempts(rows: Facts["rows"], now: number) {
	const attempts = new Map<string, Facts["rows"][number]>();
	for (const attempt of rows) {
		const telemetryAt =
			typeof attempt.telemetryStartedAt === "string"
				? Date.parse(attempt.telemetryStartedAt)
				: NaN;
		const matches =
			telemetryAt >= Date.parse(attempt.startedAt) &&
			telemetryAt <=
				(attempt.finishedAt ? Date.parse(attempt.finishedAt) : now);
		const candidate = matches
			? attempt
			: {
					...attempt,
					sessionId: null,
					model: null,
					costUsd: null,
					inputTokens: null,
					outputTokens: null,
				};
		const previous = attempts.get(attempt.id);
		// Multiple reports of one host session must never multiply Attempts or usage.
		if (!previous || (!previous.sessionId && candidate.sessionId))
			attempts.set(attempt.id, candidate);
	}
	return [...attempts.values()];
}

function runnerIdentity(
	attempt: Facts["rows"][number],
	metrics: Record<string, unknown>,
) {
	const harness = attempt.externalSessionKey?.split(":")[0];
	const executor =
		harness === "claude" ? "claude-code" : harness || attempt.executorType;
	const model =
		typeof metrics.modelId === "string"
			? metrics.modelId
			: typeof attempt.model === "string"
				? attempt.model
				: null;
	return { executor, model };
}

export function summarizeDailyRunnerScorecard(
	facts: ScorecardFacts,
	now: number,
) {
	const recent = facts.attempts.filter((attempt) => {
		const started = Date.parse(attempt.startedAt);
		return (
			attempt.executorType === "external_agent" &&
			started >= now - DAY &&
			started <= now
		);
	});
	const runners = new Map<
		string,
		{ runs: number; finished: number; failed: number; models: Set<string> }
	>();
	for (const attempt of recent) {
		const { metadata } = attempt;
		const metrics = isRecord(metadata.runnerMetrics)
			? metadata.runnerMetrics
			: {};
		const { executor, model } = runnerIdentity(attempt, metrics);
		let row = runners.get(executor);
		if (!row) {
			row = { runs: 0, finished: 0, failed: 0, models: new Set<string>() };
			runners.set(executor, row);
		}
		row.runs++;
		if (attempt.outcome !== null) row.finished++;
		if (
			attempt.outcome === "failed" ||
			attempt.outcome === "expired" ||
			attempt.outcome === "rejected"
		)
			row.failed++;
		if (model) row.models.add(model);
	}
	return [...runners].map(([agent, { models, ...counts }]) => ({
		agent,
		...counts,
		model: [...models].sort().join(", ") || null,
	}));
}

export type ScorecardFacts = ReturnType<typeof prepareScorecardFacts>;

export const commitKey = (repository: string, branch: string, sha: string) =>
	JSON.stringify([repository, branch, sha]);

export function prepareScorecardFacts(facts: Facts, now: number) {
	const eventSchema = RepositoryEventSchema.pick({
		kind: true,
		repository: true,
		branch: true,
		sha: true,
		workItemId: true,
		occurredAt: true,
		commits: true,
	});
	const events = facts.observations
		.flatMap((observation) => {
			const { createdAt, ...data } = observation;
			const event = eventSchema.safeParse({
				...data,
				workItemId: observation.workItemId ?? undefined,
				occurredAt: observation.occurredAt ?? undefined,
				commits: observation.commits ?? undefined,
			}).data;
			return event
				? [{ ...event, at: Date.parse(event.occurredAt ?? createdAt) }]
				: [];
		})
		.filter((event) => event.at <= now);
	type Event = (typeof events)[number];
	const pushes = new Map<string, Event[]>();
	const checks = new Map<string, Event[]>();
	const reversals = new Map<string, Event[]>();
	const add = (index: Map<string, Event[]>, id: string, event: Event) => {
		const group = index.get(id);
		if (group) group.push(event);
		else index.set(id, [event]);
	};
	for (const event of events) {
		if (event.kind === "push") {
			if (event.workItemId)
				add(pushes, JSON.stringify([event.sha, event.workItemId]), event);
			for (const commit of event.commits ?? []) {
				if (commit.workItemId)
					add(pushes, JSON.stringify([commit.sha, commit.workItemId]), event);
				if (commit.revertsSha)
					add(
						reversals,
						commitKey(event.repository, event.branch, commit.revertsSha),
						event,
					);
			}
		} else if (event.kind === "ci_red" || event.kind === "ci_green")
			add(checks, commitKey(event.repository, event.branch, event.sha), event);
	}
	return {
		attempts: scorecardAttempts(facts.rows, now),
		interactions: facts.interactions,
		pushes,
		checks,
		reversals,
	};
}

export function summarizeAgentHistory(
	{ attempts, pushes, checks, reversals }: ScorecardFacts,
	now: number,
): History {
	return {
		observedAt: new Date(now).toISOString(),
		windows: ([7, 30] as const).map((days) => {
			const since = now - days * DAY;
			const groups = new Map<
				string,
				{
					row: Row;
					items: Set<string>;
					landed: Set<string>;
					durations: number[];
					cost: number | null;
					tokens: number | null;
					commits: Map<string, string>;
				}
			>();
			for (const attempt of attempts) {
				const started = Date.parse(attempt.startedAt);
				if (!Number.isFinite(started) || started < since || started > now)
					continue;
				const { metadata } = attempt;
				const metrics = isRecord(metadata.runnerMetrics)
					? metadata.runnerMetrics
					: {};
				const { executor, model } = runnerIdentity(attempt, metrics);
				const key = JSON.stringify([executor, model]);
				let group = groups.get(key);
				if (!group) {
					group = {
						row: {
							executor,
							model,
							attempts: 0,
							items: 0,
							succeeded: 0,
							landedUnverified: 0,
							waitingOnUser: 0,
							failed: 0,
							cancelled: 0,
							expired: 0,
							rejected: 0,
							unsettled: 0,
							successRate: null,
							medianSettleMs: null,
							p90SettleMs: null,
							attemptsPerItem: 0,
							landedItems: 0,
							costPerLandedItemUsd: null,
							tokensPerLandedItem: null,
							reverts: null,
							redCi: null,
							qualityObservedCommits: 0,
							landedCommits: 0,
						},
						items: new Set(),
						landed: new Set(),
						durations: [],
						cost: 0,
						tokens: 0,
						commits: new Map(),
					};
					groups.set(key, group);
				}
				const { row } = group;
				row.attempts++;
				group.items.add(attempt.workItemId);
				let settledOutcome = true;
				switch (attempt.outcome) {
					case "succeeded":
						row.succeeded++;
						break;
					case "landed_unverified":
						row.landedUnverified++;
						break;
					case "waiting_on_user":
						row.waitingOnUser++;
						break;
					case "failed":
						row.failed++;
						break;
					case "cancelled":
						row.cancelled++;
						break;
					case "expired":
						row.expired++;
						break;
					case "rejected":
						row.rejected++;
						break;
					default:
						row.unsettled++;
						settledOutcome = false;
						break;
				}
				const finished = attempt.finishedAt
					? Date.parse(attempt.finishedAt)
					: NaN;
				if (settledOutcome && finished >= started && finished <= now)
					group.durations.push(finished - started);
				const cost =
					number(metrics.estimatedCostUsd) ?? number(attempt.costUsd);
				const input = number(metrics.tokensIn) ?? number(attempt.inputTokens);
				const output =
					number(metrics.tokensOut) ?? number(attempt.outputTokens);
				group.cost =
					group.cost !== null && cost !== null ? group.cost + cost : null;
				group.tokens =
					group.tokens !== null && input !== null && output !== null
						? group.tokens + input + output
						: null;
				const settlement = WorkAttemptSettlementSchema.safeParse(
					metadata.settlement,
				).data;
				// Recovery/verification of old source is not a new landed item.
				if (
					(attempt.outcome === "succeeded" ||
						attempt.outcome === "landed_unverified") &&
					(settlement?.mode === "commit" ||
						settlement?.mode === "repository_commit")
				) {
					group.landed.add(attempt.workItemId);
					for (const sha of workSettlementCommits(settlement))
						group.commits.set(sha, attempt.workItemId);
				}
			}
			for (const group of groups.values()) {
				const { row, durations } = group;
				row.items = group.items.size;
				row.landedItems = group.landed.size;
				row.attemptsPerItem = row.attempts / row.items;
				const settled = row.attempts - row.unsettled;
				row.successRate = settled ? row.succeeded / settled : null;
				durations.sort((a, b) => a - b);
				if (durations.length && durations.length === settled) {
					const middle = Math.floor(durations.length / 2);
					row.medianSettleMs =
						durations.length % 2
							? durations[middle]!
							: (durations[middle - 1]! + durations[middle]!) / 2;
					row.p90SettleMs = durations[Math.ceil(durations.length * 0.9) - 1]!;
				}
				row.costPerLandedItemUsd =
					row.landedItems && group.cost !== null
						? group.cost / row.landedItems
						: null;
				row.tokensPerLandedItem =
					row.landedItems && group.tokens !== null
						? group.tokens / row.landedItems
						: null;
				row.landedCommits = group.commits.size;
				const reverted = new Set<string>();
				const red = new Set<string>();
				const observed = new Set<string>();
				for (const [sha, workId] of group.commits) {
					for (const push of pushes.get(JSON.stringify([sha, workId])) ?? []) {
						const id = commitKey(push.repository, push.branch, sha);
						if (reversals.get(id)?.some((event) => event.at >= push.at))
							reverted.add(sha);
						const matching =
							checks
								.get(id)
								?.filter(
									(event) => event.at >= push.at && event.workItemId === workId,
								) ?? [];
						if (matching.some((event) => event.kind === "ci_red")) red.add(sha);
						if (matching.length) observed.add(sha);
					}
				}
				row.qualityObservedCommits = observed.size;
				// A positive receipt is useful with partial coverage; absence is not zero.
				row.reverts =
					reverted.size ||
					(observed.size === group.commits.size && observed.size ? 0 : null);
				row.redCi =
					red.size ||
					(observed.size === group.commits.size && observed.size ? 0 : null);
			}
			return {
				days,
				since: new Date(since).toISOString(),
				rows: [...groups.values()]
					.map((group) => group.row)
					.sort(
						(a, b) =>
							a.executor.localeCompare(b.executor) ||
							(a.model ?? "").localeCompare(b.model ?? ""),
					),
			};
		}),
	};
}
