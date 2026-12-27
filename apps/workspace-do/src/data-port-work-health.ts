import {
	listOsWorkspaceResources,
	listOsWorkspaceSkillLinkCandidates,
} from "@tedix/db/queries/os-workspaces/resources";
import { isWorkspaceSkillResource } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	listLatestWorkAttemptSummaries,
	listLiveWorkAttemptHolders,
} from "@tedix/db/queries/work-items/attempt-reads";
import { listDispatcherHealthReports } from "@tedix/db/queries/work-items/dispatcher-health-reports";
import { getDispatcherHealthSettings } from "@tedix/db/queries/work-items/dispatcher-health-settings";
import { listWorkItemReadinessProjection } from "@tedix/db/queries/work-items/readiness-projection";
import { listFactoryHealth } from "@tedix/db/queries/factories/health";
import { factoryTimestampMs } from "@tedix/db/queries/factories/verdict";
import { listWorkflowRunEpochEvidence } from "@tedix/db/queries/skill-run-epochs";
import type {
	FactoryHealthReport,
	RunnerHealthReport,
	WorkspaceSnapshot,
} from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";
import { workReadScope } from "./data-port-work-projects";

interface WorkHealthHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "core"
		| "excludedWorkProject"
		| "organizationId"
		| "personScope"
		| "workspaceFiles"
		| "workspaceId"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
	workspace: () => Promise<WorkspaceSnapshot>;
}

export async function runnerHealth(
	host: WorkHealthHost,
	projectId?: string,
): Promise<RunnerHealthReport> {
	const { projectIds, excludeProjectId } = await workReadScope(host);
	if (
		(projectId && projectId === excludeProjectId) ||
		(projectIds && (!projectId || !projectIds.includes(projectId)))
	)
		throw new Error("Specify a project linked to this workspace");

	const orgId = host.deps.organizationId;
	const now = new Date();
	const observedAt = now.toISOString();
	const [page, reports, settings] = await Promise.all([
		listWorkItemReadinessProjection(host.deps.core, {
			orgId,
			projectId,
			excludeProjectId,
			observedAt,
			limit: 50,
		}),
		projectIds ? [] : listDispatcherHealthReports(host.deps.core, orgId),
		projectIds ? null : getDispatcherHealthSettings(host.deps.core, orgId),
	]);
	const [attempts, holders] = await Promise.all([
		listLatestWorkAttemptSummaries(host.deps.core, {
			orgId,
			workItemIds: page.data.map(({ workItem }) => workItem.id),
			includeAttemptNumber: true,
		}),
		listLiveWorkAttemptHolders(host.deps.core, { orgId }),
	]);
	const lanes = settings
		? reports.filter(
				(report) =>
					report.running &&
					Math.floor(
						Math.max(0, now.getTime() - Date.parse(report.reportedAt)) / 1000,
					) <= settings.reportStaleAfterSeconds,
			)
		: null;
	const admissions = lanes?.flatMap(
		({ lastAdmissionAt }) => lastAdmissionAt ?? [],
	);

	return {
		observedAt,
		projectId: projectId ?? null,
		dispatcher: lanes && {
			runningLanes: lanes.length,
			inFlightJobs: lanes.reduce(
				(total, lane) => total + (lane.duty?.activity?.currentCount ?? 0),
				0,
			),
			lastAdmissionAt: admissions?.sort().at(-1) ?? null,
			lanes: lanes.map((lane) => ({
				executor: lane.executor,
				lane: lane.lane,
				inFlight: lane.duty?.activity?.currentCount ?? 0,
				lastAdmissionAt: lane.lastAdmissionAt ?? null,
				topReason: lane.topReason
					? wrapUntrustedInput(
							withoutWorkFigures(lane.topReason),
							"dispatch_reason",
						)
					: null,
				topReasonCount: lane.topReasonCount ?? null,
			})),
		},
		hasMoreWork: page.hasMore,
		work: page.data.map(({ workItem, readiness }) => ({
			id: workItem.id,
			title: wrapUntrustedInput(workItem.title, "work_item"),
			readiness: readiness.state,
			// A live Attempt holds the item: it is running, whatever readiness says.
			ready: readiness.ready && !holders.has(workItem.id),
			running: holders.has(workItem.id),
			reasons: readiness.reasons.map(({ detail }) =>
				wrapUntrustedInput(withoutWorkFigures(detail), "dispatch_reason"),
			),
			attemptNumber: attempts.get(workItem.id)?.attemptNumber ?? 0,
		})),
	};
}

export async function factoryHealth(
	host: WorkHealthHost,
	input: {
		factory?: string;
		runs?: number;
	},
): Promise<FactoryHealthReport> {
	const { projectIds, excludeProjectId } = await workReadScope(host);
	const now = new Date();
	const runLimit = Math.min(30, Math.max(1, Math.trunc(input.runs ?? 7)));
	const wanted = input.factory?.trim();
	const today = now.toISOString().slice(0, 10);
	const isToday = (at: string | null) => {
		const ms = factoryTimestampMs(at);
		return (
			Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === today
		);
	};
	const [health, links, candidates] = await Promise.all([
		listFactoryHealth(host.deps.core, {
			orgId: host.deps.organizationId,
			now,
			runLimit,
			artifactBucket: host.deps.workspaceFiles,
		}),
		projectIds &&
			listOsWorkspaceResources(host.deps.core, {
				...host.scope,
				status: "active",
				limit: 500,
			}),
		projectIds &&
			listOsWorkspaceSkillLinkCandidates(host.deps.core, host.scope),
	]);
	const workspaceSkills = new Set([
		...(links ?? [])
			.filter(isWorkspaceSkillResource)
			.map((link) => link.providerResourceId),
		...(candidates ?? []).map((candidate) => candidate.skillId),
	]);
	const reached = health.filter(
		(entry) =>
			entry.projectId !== excludeProjectId &&
			(!projectIds ||
				entry.workspaceId === host.deps.workspaceId ||
				workspaceSkills.has(entry.skillId) ||
				(!!entry.projectId && projectIds.includes(entry.projectId))) &&
			(!wanted || entry.slug === wanted || entry.skillId === wanted),
	);
	const epochEvidence = await listWorkflowRunEpochEvidence(
		host.deps.core,
		host.deps.organizationId,
		reached.flatMap((entry) =>
			entry.runs
				.filter((run) => run.status === "failed" || run.executionEpoch > 0)
				.map((run) => run.runId),
		),
		host.deps.workspaceFiles,
	);
	const factories = reached.map((entry) => {
		// Today's failures first, then the rest newest first.
		const runs = entry.runs
			.flatMap((run) => {
				const evidence = epochEvidence.get(run.runId);
				const previous =
					evidence?.previousEpochs
						.filter((epoch) => epoch.executionEpoch < run.executionEpoch)
						.map((epoch) => ({
							executionEpoch: epoch.executionEpoch,
							status: epoch.status,
							firedAt: epoch.startedAt,
							finishedAt: epoch.completedAt,
							error: epoch.error,
							failedStep: epoch.failedStep,
							delivered: null,
						})) ?? [];
				return [
					{
						...run,
						failedStep:
							evidence?.executionEpoch === run.executionEpoch
								? evidence.failedStep
								: null,
					},
					...previous,
				].map((epoch) => ({
					runId: run.runId,
					executionEpoch: epoch.executionEpoch,
					status: epoch.status,
					trigger: run.trigger,
					today: isToday(epoch.firedAt ?? epoch.finishedAt),
					firedAt: epoch.firedAt,
					finishedAt: epoch.finishedAt,
					error: epoch.error
						? wrapUntrustedInput(
								withoutWorkFigures(epoch.error).slice(0, 500),
								"factory_run_error",
							)
						: null,
					failedStep: epoch.failedStep
						? wrapUntrustedInput(epoch.failedStep, "factory_run_step")
						: null,
					delivered: epoch.delivered,
				}));
			})
			.sort(
				(a, b) =>
					Number(b.today && b.status === "failed") -
						Number(a.today && a.status === "failed") ||
					(factoryTimestampMs(b.firedAt) || 0) -
						(factoryTimestampMs(a.firedAt) || 0),
			);
		return {
			slug: entry.slug,
			name: entry.name,
			verdict: entry.verdict,
			reason: entry.reason,
			ranToday: entry.ranToday,
			owner: entry.ownerTediName,
			cron: entry.cron,
			scheduleEnabled: entry.scheduleEnabled,
			lastFiredAt: entry.lastFiredAt,
			nextFireAt: entry.nextFireAt,
			scheduleError: entry.scheduleError
				? wrapUntrustedInput(
						withoutWorkFigures(entry.scheduleError).slice(0, 300),
						"factory_schedule",
					)
				: null,
			runs,
		};
	});
	const failedToday = (f: (typeof factories)[number]) =>
		f.runs.some((run) => run.today && run.status === "failed");
	factories.sort(
		(a, b) =>
			Number(failedToday(b)) - Number(failedToday(a)) ||
			Number(b.verdict === "failing") - Number(a.verdict === "failing"),
	);
	return { checkedAt: now.toISOString(), factories };
}
