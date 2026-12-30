import {
	PAUSED_ATTEMPT_RUNTIME_STATE,
	presentedAttemptRuntimeState,
} from "@tedix/db/queries/work-items/attempt-pause";
import {
	readAgentScorecardActivity,
	readAgentScorecardHistory,
} from "@tedix/db/queries/work-items/agent-scorecard";
import {
	prepareScorecardFacts,
	summarizeAgentHistory,
	summarizeDailyRunnerScorecard,
} from "../../../services/agent-history";
import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { summarizeAgentWeeklyScorecard } from "../../../services/agent-weekly-scorecard";
import { summarizeTediScorecard } from "../../../services/agent-scorecard";
import { organizationMachineRuntime } from "../../../services/organization-machine";
import {
	listOrgWorkAttempts,
	listOrgWorkRecovery,
} from "@tedix/db/queries/work-items/projections";
import { summarizeWorkAttemptOutcomes } from "@tedix/db/queries/work-items/attempt-outcomes";
import { summarizeWorkCostVariance } from "@tedix/db/queries/work-items/work-cost-variance";
import { WorkItemCheckVerdictSchema } from "@tedix/api-contract/schemas/work-item-verification";
import { readWorkVerificationOutcomes } from "@tedix/db/queries/work-items/verification-outcome-reads";
import { summarizeWorkVerificationOutcomes } from "@tedix/db/queries/work-items/verification-outcome-summary";
import { readWorkLeadTime } from "@tedix/db/queries/work-items/progress";
import { listWorkItemReadinessProjection } from "@tedix/db/queries/work-items/readiness-projection";
import { requireOrgId } from "../../org-scope";
import { withAuthorization } from "../../orpc-authorization";
import { authOs } from "./work-authorization";
import { newestWorkAttemptSteps } from "@tedix/db/queries/work-items/attempt-step-reads";
import { readLaneStates } from "@tedix/db/queries/work-items/lane-state";

const DAY_MS = 86_400_000;

const projectionOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Read-only Work factory projections are restricted to the caller's organization",
		},
		"mcp:messaging.read",
	),
);
// Queue readiness, verification and the agent scorecard are advertised to Work readers.
const workReadProjectionOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Read-only Work projections are restricted to the caller's organization",
		},
		"mcp:work.read",
	),
);

export const listReadinessProjectionProcedure =
	workReadProjectionOs.listReadinessProjection.handler(
		async ({ input, context }) => {
			const orgId = requireOrgId(context);
			const page = await listWorkItemReadinessProjection(context.db, {
				orgId,
				excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
				projectId: input?.projectId,
				workKind: input?.workKind,
				workItemIds: input?.workItemIds,
				cursor: input?.cursor
					? {
							createdAt: input.cursor.at,
							id: input.cursor.id,
							priority: input.cursor.priority,
						}
					: undefined,
				limit: input?.limit,
				observedAt: new Date().toISOString(),
			});
			return {
				...page,
				data: page.data.map(({ workItem, readiness }) => ({
					workItem,
					readiness,
				})),
				nextCursor: page.nextCursor
					? {
							at: page.nextCursor.createdAt,
							id: page.nextCursor.id,
							priority: page.nextCursor.priority,
						}
					: null,
			};
		},
	);

/**
 * Attempt summaries can hold a whole agent transcript. The org-wide projection
 * is a paging index, so each row keeps a short summary; the full text stays on
 * the per-item attempt ledger. Without this, five settled rows overflow a
 * delegated tedi's tool-result budget and every page arrives clipped.
 */
export const ATTEMPT_PROJECTION_SUMMARY_CHARS = 480;

export function boundAttemptProjectionSummary(
	summary: string | null,
): string | null {
	if (summary === null || summary.length <= ATTEMPT_PROJECTION_SUMMARY_CHARS)
		return summary;
	return `${summary.slice(0, ATTEMPT_PROJECTION_SUMMARY_CHARS - 1).trimEnd()}…`;
}

export const listAttemptProjectionProcedure =
	projectionOs.listAttemptProjection.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const now = new Date().toISOString();
		const page = await listOrgWorkAttempts(context.db, {
			orgId,
			excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
			// What runs now is a count of the organization's Work, the same for
			// every member; the other reads feed a person's own updates.
			viewerUserId:
				!input.live && context.authType === "user"
					? context.user?.sub
					: undefined,
			liveAt: input.live ? now : undefined,
			projectId: input.projectId,
			workItemId: input.workItemId,
			runtimeStates: input.runtimeStates?.map((state) =>
				state === "paused" ? PAUSED_ATTEMPT_RUNTIME_STATE : state,
			),
			outcomes: input.outcomes,
			executorType: input.executorType,
			feedActor: input.feedActor,
			cursor: input.cursor,
			limit: input.limit,
		});
		const lastSteps = input.live
			? new Map(
					(page.data.length
						? await newestWorkAttemptSteps(
								context.db,
								orgId,
								page.data.map((row) => row.attempt.id),
							)
						: []
					).map((step) => [step.stepAttemptId, step]),
				)
			: undefined;
		const lastStepOf = (attemptId: string) => {
			const step = lastSteps?.get(attemptId);
			return step
				? {
						at: step.stepAt,
						kind: step.stepKind,
						// Commands and tool names are for the run page, not a glance.
						text: step.stepKind === "message" ? step.stepText : null,
					}
				: null;
		};
		const laneStates =
			input.includeLaneState === false
				? undefined
				: await readLaneStates(
						context.db,
						orgId,
						page.data.flatMap((row) =>
							row.attempt.metadata.lane === true ? [row.attempt.id] : [],
						),
						now,
					);
		return {
			...page,
			data: page.data.map((row) => ({
				...row,
				attempt: {
					...row.attempt,
					runtimeState: presentedAttemptRuntimeState(row.attempt.runtimeState),
					summary: boundAttemptProjectionSummary(row.attempt.summary),
				},
				laneState:
					input.includeLaneState === false
						? undefined
						: row.attempt.metadata.lane === true
							? (laneStates?.get(row.attempt.id) ?? null)
							: null,
				...(lastSteps ? { lastStep: lastStepOf(row.attempt.id) } : {}),
			})),
		};
	});

export const getAttemptOutcomeSummaryProcedure =
	projectionOs.getAttemptOutcomeSummary.handler(async ({ input, context }) => {
		const filters = {
			orgId: requireOrgId(context),
			viewerUserId: context.authType === "user" ? context.user?.sub : undefined,
			projectId: input.projectId,
			workKind: input.workKind,
			limit: input.limit,
		};
		const until = input.until ?? new Date().toISOString();
		const since =
			input.since ??
			(input.includeCostVariance
				? new Date(Date.parse(until) - 7 * 86_400_000).toISOString()
				: undefined);
		const [summary, costVariance] = await Promise.all([
			summarizeWorkAttemptOutcomes(context.db, {
				...filters,
				since,
				until: input.includeCostVariance ? until : input.until,
				includeReportMetrics: true,
			}),
			input.includeCostVariance && since
				? summarizeWorkCostVariance(context.db, { ...filters, since, until })
				: undefined,
		]);
		return {
			...summary,
			...(costVariance === undefined ? {} : { costVariance }),
			rows: summary.rows.map(
				({ costMicros, costPerSuccessMicros, ...row }) => ({
					...row,
					costUsd: costMicros / 1_000_000,
					costPerSuccessUsd:
						costPerSuccessMicros === null
							? null
							: costPerSuccessMicros / 1_000_000,
				}),
			),
		};
	});

export const getVerificationOutcomesProcedure =
	workReadProjectionOs.getVerificationOutcomes.handler(
		async ({ input, context }) => {
			const observedAt = new Date().toISOString();
			return {
				observedAt,
				rows: await summarizeWorkVerificationOutcomes(context.db, {
					orgId: requireOrgId(context),
					projectId: input.projectId,
					since: new Date(input.since).toISOString(),
					until: new Date(input.until).toISOString(),
					observedAt,
				}),
			};
		},
	);

export const getItemVerificationOutcomesProcedure =
	workReadProjectionOs.getItemVerificationOutcomes.handler(
		async ({ input, context }) => {
			const observedAt = new Date().toISOString();
			const delivery = await readWorkVerificationOutcomes(context.db, {
				orgId: requireOrgId(context),
				workItemId: input.id,
				observedAt,
			});
			return {
				workItemId: input.id,
				observedAt,
				delivery: delivery
					? {
							...delivery,
							checkVerdict:
								WorkItemCheckVerdictSchema.safeParse(delivery.checkVerdict)
									.data ?? null,
						}
					: null,
			};
		},
	);

export const getLeadTimeProcedure = authOs.getLeadTime
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const excludeProjectId = await excludedAgentReviewProjectId(context, orgId);
		return readWorkLeadTime(
			context.db,
			orgId,
			input,
			new Date(),
			excludeProjectId,
		);
	});

export const listRecoveryProjectionProcedure =
	projectionOs.listRecoveryProjection.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const observedAt = new Date().toISOString();
		return {
			...(await listOrgWorkRecovery(context.db, {
				orgId,
				excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
				projectId: input.projectId,
				workKind: input.workKind,
				riskLevel: input.riskLevel,
				priority: input.priority,
				signal: input.signal,
				observedAt,
				cursor: input.cursor,
				limit: input.limit,
			})),
			observedAt,
		};
	});

export const getAgentScorecardProcedure =
	workReadProjectionOs.getAgentScorecard.handler(async ({ context, input }) => {
		const now = Date.now();
		const scope = {
			orgId: requireOrgId(context),
			projectId: input.projectId,
			projectIds: input.projectIds,
			viewerUserId: context.authType === "user" ? context.user?.sub : undefined,
			now: new Date(now).toISOString(),
			// Logged as each read settles, so a request cut off by the MCP
			// timeout still shows which read held it.
			onPhase: (phase: string, phaseMs: number, rows: number) =>
				console.info({ event: "agent_scorecard_read", phase, phaseMs, rows }),
		};
		// Both projections share the request's connection pool; a read waits
		// for a free connection, so neither waits for the other to finish.
		const [activity, history, machineCalls] = await Promise.all([
			readAgentScorecardActivity(context.db, {
				...scope,
				since: new Date(now - DAY_MS).toISOString(),
			}),
			readAgentScorecardHistory(context.db, {
				...scope,
				since: new Date(now - 30 * DAY_MS).toISOString(),
				// Only the weekly scorecard groups by Work size and tags. The
				// text bound gets a day of margin for zoneless stored times.
				taskFeaturesSince: new Date(now - 8 * DAY_MS).toISOString(),
			}),
			// A computer call names no Work, so a project scorecard counts none.
			input.projectId || input.projectIds
				? []
				: organizationMachineRuntime(context.env).organizationMachineTediCalls({
						orgId: scope.orgId,
						from: new Date(now - DAY_MS).toISOString(),
						until: scope.now,
					}),
		]);
		const tedis = summarizeTediScorecard({ ...activity, machineCalls }, now);
		const facts = prepareScorecardFacts(history, now);
		const daily = [
			...summarizeDailyRunnerScorecard(facts, now),
			...tedis.map((row) => ({
				agent: `${row.runner} (tedi)`,
				runs: row.started,
				finished: row.finished,
				failed: row.failed,
				model: row.model,
			})),
		].sort((a, b) => b.runs - a.runs || a.agent.localeCompare(b.agent));
		return {
			daily,
			tedis: tedis.map(({ finished, model, ...row }) => row),
			history: summarizeAgentHistory(facts, now),
			weekly: summarizeAgentWeeklyScorecard(facts, now),
			localMetrics: activity.localMetrics.map((metric) => ({
				attemptId: metric.attemptId,
				telemetryStartedAt:
					typeof metric.telemetryStartedAt === "string"
						? metric.telemetryStartedAt
						: null,
				inputTokens:
					typeof metric.inputTokens === "number" &&
					Number.isFinite(metric.inputTokens)
						? metric.inputTokens
						: null,
				outputTokens:
					typeof metric.outputTokens === "number" &&
					Number.isFinite(metric.outputTokens)
						? metric.outputTokens
						: null,
				costUsd:
					typeof metric.costUsd === "number" && Number.isFinite(metric.costUsd)
						? metric.costUsd
						: null,
			})),
		};
	});
