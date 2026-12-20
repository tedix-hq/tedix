import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { listRunnerPolicyRevisions } from "@tedix/db/queries/runner-policy";
import { getRunnerRules } from "@tedix/db/queries/runner-rules";
import { SupervisorActivitySchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { isMachineWriteTool } from "@tedix/api-contract/schemas/machine-tool-names";
import type { DispatcherHealthReportRow } from "@tedix/db/schema/dispatcher-health";
import {
	listDispatcherHealthReports,
	upsertDispatcherHealthReport,
} from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { getDispatcherHealthSettings } from "@tedix/db/queries/work-items/dispatcher-health-settings";
import { listDispatcherWorkReferences } from "@tedix/db/queries/work-items/dispatcher-work-references";
import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { requireOrgId } from "../org-scope";
import { machineReporterAccount } from "./machines-principal";
import { withAuthorization } from "../orpc-authorization";
import { os } from "./dispatcher-health-os";
import { readPlatformCheckFixture } from "./platform-check-verification";
import {
	getRunnerPolicy,
	policyHistory,
	restoreRunnerProviders,
	setRunnerPolicy,
} from "./runner-policy-procedures";
import {
	getProviderKeySpend,
	importOpenCodeGateways,
	listProviderKeyModels,
	testProviderKey,
	testRunnerGateway,
	verifySavedGateway,
} from "./runner-gateway-procedures";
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
	return {
		reporterId: row.reporterId,
		executor: row.executor,
		lane: row.lane,
		running: row.running,
		observedAt: row.observedAt,
		reportedAt: row.reportedAt,
		lastAdmissionAt: row.lastAdmissionAt,
		duty: row.duty ?? null,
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
			topReason: input.topReason?.reason ?? null,
			topReasonCount: input.topReason?.count ?? null,
			duty: input.duty ?? null,
			machineName: input.machineName ?? null,
			cliVersion: input.cliVersion ?? null,
			machineTools: input.machineTools ?? null,
			reportedBy,
			rulesSkillId: input.rulesSkillId ?? null,
		});
		announceCommittedSupervisorChange(orgId);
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
		const [{ reportStaleAfterSeconds: staleAfterSeconds }, [policy]] =
			await Promise.all([
				getDispatcherHealthSettings(context.db, orgId),
				isD1CoreStore(context.env)
					? []
					: listRunnerPolicyRevisions(context.db, orgId, 1),
			]);
		// Keep missed heartbeats visible for a day after the configured grace period.
		const reportedSince = new Date(
			now.getTime() - (staleAfterSeconds + 86_400) * 1_000,
		).toISOString();
		const rows = await listDispatcherHealthReports(
			context.db,
			orgId,
			reportedSince,
		);
		const reports = withRetiredLanes(
			rows.map((row) => toReport(row, now, staleAfterSeconds)),
		);
		const fresh = reports.filter(
			(row) =>
				!row.stale &&
				now.getTime() - Date.parse(row.observedAt) <= staleAfterSeconds * 1000,
		);
		const ids = fresh.flatMap(({ duty }) => [
			...(duty?.activity?.current.map(({ id }) => id) ?? []),
			...(duty?.activity?.hostedSessions?.map(({ id }) => id) ?? []),
			...(duty?.activity?.waiting.map(({ id }) => id) ?? []),
			...(duty?.activity?.lastCompleted
				? [duty.activity.lastCompleted.id]
				: []),
			...(duty?.skips?.entries.map(({ workItemId }) => workItemId) ?? []),
		]);
		const work = new Map(
			(await listDispatcherWorkReferences(context.db, orgId, ids)).map(
				(row) => [row.id, row],
			),
		);
		for (const report of reports) {
			const duty = report.duty;
			if (!duty) continue;
			if (duty.skips) {
				const observedAt = Date.parse(duty.skips.observedAt);
				if (
					report.running &&
					fresh.includes(report) &&
					observedAt <= now.getTime() &&
					now.getTime() - observedAt <= staleAfterSeconds * 1000
				) {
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
			currentRoutingRevision: policy?.revision ?? 0,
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
