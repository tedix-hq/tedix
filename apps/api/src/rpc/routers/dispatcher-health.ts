import { getRunnerRules } from "@tedix/db/queries/runner-rules";
import { SupervisorActivitySchema } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	withoutAllowancePercentages,
	withoutAllowanceText,
	withoutPlanAllowances,
} from "@tedix/api-contract/utils/allowance-figures";
import { isMachineWriteTool } from "@tedix/api-contract/schemas/machine-tool-names";
import type { DispatcherHealthReportRow } from "@tedix/db/schema/dispatcher-health";
import {
	listDispatcherHealthReports,
	upsertDispatcherHealthReport,
} from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { getDispatcherHealthSettings } from "@tedix/db/queries/work-items/dispatcher-health-settings";
import {
	listDispatcherAdmissionReferences,
	listDispatcherWorkReferences,
} from "@tedix/db/queries/work-items/dispatcher-work-references";
import { presentedAttemptRuntimeState } from "@tedix/db/queries/work-items/attempt-pause";
import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { requireOrgId } from "../org-scope";
import { machineReporterAccount } from "./machines-principal";
import {
	callerReceivesBillingFigures,
	withAuthorization,
} from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { readPlatformCheckFixture } from "./platform-check-verification";
import {
	getRunnerPolicy,
	policyHistory,
	restoreRunnerProviders,
	refreshAzureCredits,
	setRunnerPolicy,
} from "./runner-policy-procedures";
import {
	importOpenCodeGateways,
	testRunnerGateway,
	verifySavedGateway,
} from "./runner-gateway-procedures";
import {
	getProviderKeySpend,
	listProviderKeyModels,
	testProviderKey,
} from "./runner-provider-key-procedures";
import {
	listRunnerThroughput,
	reportRunnerThroughput,
} from "./runner-throughput";
import { getSupervisorActivity, watchSupervisor } from "./supervisor-activity";

function toReport(
	row: DispatcherHealthReportRow,
	now: Date,
	staleAfterSeconds: number,
) {
	const ageSeconds = Math.max(
		0,
		Math.floor((now.getTime() - Date.parse(row.reportedAt)) / 1_000),
	);
	const duty = row.duty ? { ...row.duty } : null;
	if (duty) delete duty.latestAdmission;
	return {
		reporterId: row.reporterId,
		executor: row.executor,
		lane: row.lane,
		running: row.running,
		observedAt: row.observedAt,
		reportedAt: row.reportedAt,
		lastAdmissionAt: row.lastAdmissionAt,
		duty,
		machineName: row.machineName ?? null,
		cliVersion: row.cliVersion,
		machineWriteEnabled: row.machineTools?.some(isMachineWriteTool) ?? null,
		topReason:
			row.topReason === null || row.topReasonCount === null
				? null
				: { reason: row.topReason, count: row.topReasonCount },
		ageSeconds,
		staleAfterSeconds,
		stale: ageSeconds > staleAfterSeconds,
	};
}

/**
 * A stale lane whose machine still sends fresh reports was retired: its
 * supervisor no longer runs it. A stale lane on a silent machine may still be
 * live, so it stays `retired: false`.
 */
function withRetiredLanes<T extends { reporterId: string; stale: boolean }>(
	reports: T[],
): (T & { retired: boolean })[] {
	const reporting = new Set(
		reports.filter((row) => !row.stale).map((row) => row.reporterId),
	);
	return reports.map((row) => ({
		...row,
		retired: row.stale && reporting.has(row.reporterId),
	}));
}

const reportProcedure = os.report
	.use(withAuthorization("tedis:update", "work:write"))
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const now = new Date();
		// A report that names its machine also records the account that sent it:
		// only that account may later claim the machine's tool calls.
		// A caller whose account cannot be resolved still reports its health.
		const reportedBy = input.machineName
			? await machineReporterAccount(context, orgId).catch((error: unknown) => {
					console.warn(
						"[Dispatcher health] Reporter account unresolved; saving report without reportedBy",
						{
							orgId,
							reporterId: input.reporterId,
							exception: safeExceptionTopology(error),
						},
					);
					return null;
				})
			: null;
		const row = await upsertDispatcherHealthReport(context.db, {
			orgId,
			reporterId: input.reporterId,
			executor: input.executor,
			lane: input.lane,
			running: input.running,
			observedAt: input.observedAt,
			reportedAt: now.toISOString(),
			lastAdmissionAt: input.lastAdmissionAt,
			topReason: input.topReason
				? withoutAllowancePercentages(input.topReason.reason)
				: null,
			topReasonCount: input.topReason?.count ?? null,
			duty: input.duty ? withoutAllowanceText(input.duty) : null,
			machineName: input.machineName ?? null,
			cliVersion: input.cliVersion ?? null,
			machineTools: input.machineTools ?? null,
			reportedBy,
			rulesSkillId: input.rulesSkillId ?? null,
		});
		announceCommittedSupervisorChange(orgId, "runners");
		const settings = await getDispatcherHealthSettings(context.db, orgId);
		return toReport(row, now, settings.reportStaleAfterSeconds);
	});

const rulesProcedure = os.getRunnerRules
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context }) => {
		requireOrgId(context);
		return { rules: await getRunnerRules(context.db) };
	});

export const listDispatcherHealthProcedure = os.list
	.use(withAuthorization("tedis:read", "work:read"))
	.handler(async ({ context }) => {
		const now = new Date();
		const orgId = requireOrgId(context);
		const figures = callerReceivesBillingFigures(context);
		const {
			reportStaleAfterSeconds: staleAfterSeconds,
			currentRoutingRevision,
		} = await getDispatcherHealthSettings(context.db, orgId, {
			includeRoutingRevision: true,
		});
		// Keep missed heartbeats visible for a day after the configured grace period.
		const reportedSince = new Date(
			now.getTime() - (staleAfterSeconds + 86_400) * 1_000,
		).toISOString();
		const rows = await listDispatcherHealthReports(
			context.db,
			orgId,
			reportedSince,
		);
		const attemptIds = new Set(
			rows.flatMap((row) => row.duty?.latestAdmission?.attemptId ?? []),
		);
		const attempts = new Map(
			(attemptIds.size
				? await listDispatcherAdmissionReferences(context.db, {
						orgId,
						attemptIds,
						excludeProjectId: await excludedAgentReviewProjectId(
							context,
							orgId,
						),
						viewerUserId:
							context.authType === "user" ? context.user?.sub : undefined,
					})
				: []
			).map((attempt) => [attempt.attemptId, attempt]),
		);
		const reports = withRetiredLanes(
			rows.map((row) => {
				const reference = row.duty?.latestAdmission;
				const attempt = reference && attempts.get(reference.attemptId);
				const latestAdmittedAttempt =
					attempt &&
					attempt.workItemId === reference?.workItemId &&
					attempt.reporterId === row.reporterId &&
					(attempt.lane === null || attempt.lane === row.lane)
						? {
								attemptId: attempt.attemptId,
								workItemId: attempt.workItemId,
								startedAt: attempt.startedAt,
								finishedAt: attempt.finishedAt,
								runtimeState: presentedAttemptRuntimeState(
									attempt.runtimeState,
								),
								outcome: attempt.outcome,
							}
						: null;
				const report = toReport(row, now, staleAfterSeconds);
				return {
					...report,
					duty:
						report.duty && !figures
							? withoutPlanAllowances(report.duty)
							: report.duty,
					latestAdmittedAttempt,
				};
			}),
		);
		const observedSince = now.getTime() - staleAfterSeconds * 1_000;
		const ids = new Set<string>();
		const lanesWithFreshSkips = new Set<(typeof reports)[number]>();
		for (const report of reports) {
			const { duty } = report;
			if (
				!duty ||
				report.stale ||
				!(Date.parse(report.observedAt) >= observedSince)
			)
				continue;
			const { activity, skips } = duty;
			if (activity) {
				for (const { id } of activity.current) ids.add(id);
				for (const { id } of activity.hostedSessions ?? []) ids.add(id);
				for (const { id } of activity.waiting) ids.add(id);
				if (activity.lastCompleted) ids.add(activity.lastCompleted.id);
			}
			if (report.running && skips) {
				const observedAt = Date.parse(skips.observedAt);
				if (observedAt >= observedSince && observedAt <= now.getTime()) {
					lanesWithFreshSkips.add(report);
					for (const { workItemId } of skips.entries) ids.add(workItemId);
				}
			}
		}
		const work = new Map(
			(await listDispatcherWorkReferences(context.db, orgId, ids)).map(
				(row) => [row.id, row],
			),
		);
		for (const report of reports) {
			const duty = report.duty;
			if (!duty) continue;
			if (duty.skips) {
				if (lanesWithFreshSkips.has(report)) {
					const entries = duty.skips.entries.filter(
						({ workItemId }) =>
							work.get(workItemId)?.disposition === "accepted",
					);
					const dropped = duty.skips.entries.length - entries.length;
					duty.skips = {
						...duty.skips,
						entries,
						...(typeof duty.skips.total === "number"
							? { total: Math.max(entries.length, duty.skips.total - dropped) }
							: {}),
					};
				} else {
					duty.skips = undefined;
				}
			}
			const activity = duty.activity;
			if (!activity) continue;
			const acceptedWork = <Ref extends { id: string }>(ref: Ref) => {
				const row = work.get(ref.id);
				return row?.disposition === "accepted"
					? [
							{
								...ref,
								priority: row.priority,
								title: row.title.slice(0, 200) || undefined,
							},
						]
					: [];
			};
			const completed =
				activity.lastCompleted && work.get(activity.lastCompleted.id);
			const last = SupervisorActivitySchema.shape.lastCompleted.safeParse(
				completed?.disposition === "completed"
					? {
							id: completed.id,
							title: completed.title.slice(0, 200) || undefined,
							completedAt: completed.completedAt,
						}
					: null,
			);
			report.duty = {
				...duty,
				activity: {
					...activity,
					current: activity.current.flatMap(acceptedWork),
					hostedSessions: activity.hostedSessions?.flatMap(acceptedWork),
					waiting: activity.waiting.flatMap(acceptedWork),
					lastCompleted: last.success ? last.data : null,
				},
			};
		}
		return {
			reportedAt: now.toISOString(),
			currentRoutingRevision,
			data: reports,
		};
	});

export const dispatcherHealthContractRouter = os.router({
	watchSupervisor,
	getSupervisorActivity,
	reportRunnerThroughput,
	listRunnerThroughput,
	report: reportProcedure,
	list: listDispatcherHealthProcedure,
	getRunnerRules: rulesProcedure,
	getRunnerPolicy,
	listRunnerPolicyRevisions: policyHistory,
	refreshAzureCredits,
	setRunnerPolicy,
	restoreRunnerProviders,
	importOpenCodeGateways,
	testRunnerGateway,
	verifySavedGateway,
	testProviderKey,
	listProviderKeyModels,
	getProviderKeySpend,
	readPlatformCheckFixture,
});
