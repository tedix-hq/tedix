import { ORPCError } from "@orpc/server";
import { appTriggerEnabled } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { humanHandInAssignee } from "@tedix/api-contract/schemas/work-item-detail";
import {
	repeatHandoff,
	taskRepeat,
	tediRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import {
	latestStartReceipts,
	listRepeatingTasks,
} from "@tedix/db/queries/work-items/repeating-tasks";
import { getWorkItemsByIds } from "@tedix/db/queries/work-items/work-item-reads";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import {
	lastOsAppTriggerRuns,
	listTriggeredRuntimeApps,
} from "@tedix/db/queries/os-workspaces/app-triggers";
import { listOsWorkspaces } from "@tedix/db/queries/os-workspaces/workspaces";
import { listLatestSkillScheduleRunResults } from "@tedix/db/queries/skill-runs/reports";
import { activeScheduleCover } from "@tedix/db/queries/skill-schedules/cover";
import { listSkillSchedulesPage } from "@tedix/db/queries/skill-schedules/reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import {
	getTediOwnersByIds,
	listTediDisplayNamesByIds,
	listTediRoster,
} from "@tedix/db/queries/tedi-roster";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { readRunsAt } from "../../services/workspace-schedules";
import { appTriggerActor, triggersOf } from "../../services/os-app-triggers";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	callerReceivesBillingFigures,
	userHoldsPermission,
} from "../orpc-authorization";
import { signedInActor } from "./os-schedule-actor";
import { readChatSchedules } from "./os-schedule-chat";
import { readTediSchedules } from "./os-schedule-tedi";
import {
	RECENT_SCHEDULE_RUNS,
	type ScheduleUsageSource,
	withScheduleUsage,
} from "./os-schedule-usage";
import { startFailureOf } from "./work-items/repeating-task";
import { repeatsOwnTask } from "./work-items/specification-policy";

const PAGE_SIZE = 10;

export async function listAllSchedules(context: BaseContext, page: number) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (!actor && !context.tediId)
		throw createError(ErrorCodes.FORBIDDEN, "Sign in to view schedules");
	const showUsage = actor !== null && callerReceivesBillingFigures(context);
	const usageSources = new Map<OsScheduleRow, ScheduleUsageSource>();
	const offset = page * PAGE_SIZE;
	const excludedProject = await excludedAgentReviewProjectId(
		context,
		organizationId,
	);
	const tediId = context.tediId;
	const [tedis, skills, apps, workspaces, tasks] = await Promise.all([
		tediId
			? page === 0
				? getTediByIdForOrganization(context.db, tediId, organizationId).then(
						(row) => ({ data: row ? [row] : [], total: row ? 1 : 0 }),
					)
				: { data: [], total: 0 }
			: listTediRoster(context.db, {
					organizationId,
					offset,
					limit: PAGE_SIZE,
				}),
		tediId || userHoldsPermission(context, "tedis:read")
			? listSkillSchedulesPage(context.db, organizationId, {
					offset,
					limit: PAGE_SIZE,
					tediId,
					excludeParamsReferenceId: excludedProject ?? undefined,
				})
			: { schedules: [], total: 0 },
		listTriggeredRuntimeApps(coreQueryDb(context.env), {
			organizationId,
			offset,
			limit: PAGE_SIZE + 1,
		}),
		actor
			? resolveOsWorkspaceViewer(context).then((viewer) =>
					listOsWorkspaces(coreQueryDb(context.env), organizationId, viewer, {
						status: "active",
						offset,
						limit: PAGE_SIZE + 1,
					}),
				)
			: [],
		listRepeatingTasks(context.db, {
			orgId: organizationId,
			excludeProjectId: excludedProject ?? undefined,
			offset,
			limit: PAGE_SIZE + 1,
		}),
	]);
	const skillIds = skills.schedules.map((skill) => skill.skillId);
	const readSkillRuns = (limit?: number) =>
		listLatestSkillScheduleRunResults(
			context.db,
			organizationId,
			context.env.ENVIRONMENT,
			skillIds,
			excludedProject ?? undefined,
			limit,
		);
	const [runs, recentSkillRuns] = await Promise.all([
		readSkillRuns(),
		showUsage ? readSkillRuns(RECENT_SCHEDULE_RUNS) : [],
	]);
	const runsBySkillId = new Map(runs.map((run) => [run.skillId, run]));
	const now = new Date().toISOString();
	const covers = new Map(
		await Promise.all(
			skills.schedules.map(
				async (skill) =>
					[
						skill.skillId,
						await activeScheduleCover(context.db, organizationId, skill, now),
					] as const,
			),
		),
	);
	const items: OsScheduleRow[] = skills.schedules.map((skill) => {
		const run = runsBySkillId.get(skill.skillId);
		const dispatchProblemAt =
			skill.lastBudgetBlockedAt ?? (skill.lastError ? skill.updatedAt : null);
		const runIsNewer =
			run?.startedAt &&
			dispatchProblemAt &&
			Date.parse(run.startedAt) > Date.parse(dispatchProblemAt);
		let lastResult: OsScheduleRow["lastResult"] = null;
		if (skill.lastBudgetBlockedAt && !runIsNewer)
			lastResult = { status: "budget_blocked", at: skill.lastBudgetBlockedAt };
		else if (skill.lastError && !runIsNewer)
			lastResult = { status: "failed", at: null };
		else if (run)
			lastResult = {
				status: run.status,
				at: run.at ?? (run.createdBy === "schedule" ? skill.lastFireAt : null),
				skillRunId: run.id,
				...(run.skipReason ? { reason: run.skipReason } : {}),
			};
		const cover = covers.get(skill.skillId);
		const item: OsScheduleRow = {
			kind: "skill",
			id: skill.skillId,
			name: skill.skillTitle ?? skill.skillId,
			source: skill.tediName ?? "Skill",
			enabled: skill.enabled,
			cron: skill.cron,
			runsAt: readRunsAt({}, skill.skillContent ?? "") ?? undefined,
			...(cover ? { cover: { name: cover.name, until: cover.until } } : {}),
			nextRunAt:
				skill.enabled && !skill.pausedTediName ? skill.nextFireAt : null,
			...(skill.pausedTediName ? { pausedTediName: skill.pausedTediName } : {}),
			lastResult,
			canManage: actor !== null && userHoldsPermission(context, "tedis:update"),
		};
		if (showUsage)
			usageSources.set(item, {
				personId: skill.tediOwnerUserId,
				runs: recentSkillRuns
					.filter((run) => run.skillId === skill.skillId)
					.map((run) => ({ id: run.id, at: run.startedAt ?? run.at })),
			});
		return item;
	});
	const mayEndTasks =
		actor !== null &&
		(context.userRole === "owner" || context.userRole === "admin");
	const doers = await getMembersByAnyUserId(
		context.db,
		organizationId,
		tasks.flatMap((task) => humanHandInAssignee(task) ?? []),
	);
	const byTedi = tasks.slice(0, PAGE_SIZE).filter((task) => tediRepeat(task));
	const [tediNames, earlierRuns, starts, tediOwners] = await Promise.all([
		listTediDisplayNamesByIds(context.db, {
			organizationId,
			ids: byTedi.flatMap((task) => task.executorId ?? []),
		}).then(
			(rows) =>
				new Map(rows.map((row) => [row.id, row.displayName || row.name])),
		),
		getWorkItemsByIds(context.db, {
			orgId: organizationId,
			ids: byTedi.flatMap((task) =>
				typeof task.metadata?.repeatOf === "string"
					? task.metadata.repeatOf
					: [],
			),
		}).then((runs) => new Map(runs.map((run) => [run.id, run]))),
		latestStartReceipts(context.db, {
			orgId: organizationId,
			workItemIds: byTedi.map((task) => task.id),
		}),
		showUsage
			? getTediOwnersByIds(
					context.db,
					organizationId,
					byTedi.flatMap((task) => task.executorId ?? []),
				)
			: undefined,
	]);
	for (const task of tasks.slice(0, PAGE_SIZE)) {
		const repeat = taskRepeat(task.metadata);
		if (!repeat) continue;
		const doer = doers.get(humanHandInAssignee(task) ?? "");
		const tedi = tediRepeat(task);
		const handoff = repeatHandoff(task.metadata);
		const start = starts.get(task.id);
		const earlier = earlierRuns.get(String(task.metadata?.repeatOf));
		const item: OsScheduleRow = {
			kind: "task",
			id: task.id,
			name: task.title,
			...(tedi
				? {
						tediId: task.executorId ?? undefined,
						source: tediNames.get(task.executorId ?? "") ?? "Tedi",
						enabled: !tedi.paused,
						lastResult: startFailureOf(start?.metadata)
							? { status: "failed" as const, at: start!.createdAt }
							: earlier?.completedAt
								? { status: "completed" as const, at: earlier.completedAt }
								: null,
					}
				: {
						source: doer?.name || doer?.email || "A person",
						enabled: true,
					}),
			cron: "cron" in repeat ? repeat.cron : null,
			...("afterDoneDays" in repeat
				? { afterDoneDays: repeat.afterDoneDays }
				: {}),
			nextRunAt: task.dueDate,
			...(handoff ? { handoffFirstDue: handoff.firstDue } : {}),
			canManage:
				mayEndTasks ||
				(!!actor?.memberId &&
					context.userRole === "member" &&
					(await repeatsOwnTask(context, task, { id: actor.memberId }))),
		};
		items.push(item);
		if (showUsage) {
			usageSources.set(item, {
				personId: task.executorId
					? tediOwners?.get(task.executorId)
					: undefined,
				runs: earlier?.completedAt ? [{ at: earlier.completedAt }] : [],
			});
		}
	}
	const access = new Map<string, Promise<boolean>>();
	for (const { gadget, revision } of apps.slice(0, PAGE_SIZE)) {
		if (!gadget.workspaceId) continue;
		const workspaceId = gadget.workspaceId;
		let builder = access.get(workspaceId);
		if (!builder) {
			builder = requireWorkspaceCollaboratorAccess(
				context,
				workspaceId,
				"app.connect",
			)
				.then(
					(result) =>
						result.workspace.organizationId === organizationId &&
						result.role === "build",
				)
				.catch((error: unknown) => {
					if (
						error instanceof ORPCError &&
						["NOT_FOUND", "FORBIDDEN"].includes(error.code)
					)
						return false;
					throw error;
				});
			access.set(workspaceId, builder);
		}
		if (!(await builder)) continue;
		const db = coreQueryDb(context.env);
		const [appRuns, triggerActor] = await Promise.all([
			lastOsAppTriggerRuns(
				db,
				{
					organizationId,
					workspaceId,
					gadgetId: gadget.id,
					runtimeEnvironment: context.env.ENVIRONMENT,
				},
				showUsage ? RECENT_SCHEDULE_RUNS : 1,
			),
			showUsage
				? appTriggerActor(db, {
						organizationId,
						workspaceId,
						gadgetId: gadget.id,
						revisionId: revision.id,
						revisionCreatedAt: revision.createdAt,
						createdByKind: revision.createdByKind,
						createdById: revision.createdById,
					})
				: undefined,
		]);
		for (const trigger of triggersOf(revision.manifest)) {
			const enabled = appTriggerEnabled(trigger, gadget.triggerEnabled);
			const cron = trigger.kind === "schedule" ? trigger.cron : null;
			const triggerRuns = appRuns.filter(
				(item) =>
					item.triggerId === trigger.id && item.triggerKind === trigger.kind,
			);
			const [run] = triggerRuns;
			const item: OsScheduleRow = {
				kind: "app",
				id: trigger.id,
				gadgetId: gadget.id,
				workspaceId,
				name: trigger.id,
				source: gadget.name,
				enabled,
				cron,
				nextRunAt:
					enabled && cron
						? (gadget.triggerEnabled[trigger.id]?.nextRunAt ??
							nextSkillScheduleFireAt(cron, Date.now()))
						: null,
				lastResult: run ? { status: run.status, at: run.lastRunAt } : null,
				canManage: actor !== null && userHoldsPermission(context, "os:author"),
			};
			items.push(item);
			if (showUsage)
				usageSources.set(item, {
					personId: triggerActor?.publisherId,
					runs: triggerRuns.map(({ id, lastRunAt }) => ({ id, at: lastRunAt })),
				});
		}
	}
	const [tediSchedules, workspaceSchedules] = await Promise.all([
		Promise.all(
			tedis.data.map((tedi) =>
				readTediSchedules(
					context,
					tedi,
					actor,
					showUsage ? usageSources : undefined,
				),
			),
		),
		actor
			? Promise.allSettled(
					workspaces
						.slice(0, PAGE_SIZE)
						.map((workspace) =>
							readChatSchedules(
								context,
								organizationId,
								workspace,
								actor.userId,
								showUsage ? usageSources : undefined,
							),
						),
				)
			: [],
	]);
	items.push(...tediSchedules.flatMap((result) => result.items));
	items.push(
		...workspaceSchedules.flatMap((result) =>
			result.status === "fulfilled" ? result.value : [],
		),
	);
	const more =
		offset + PAGE_SIZE < Math.max(tedis.total, skills.total) ||
		apps.length > PAGE_SIZE ||
		tasks.length > PAGE_SIZE ||
		workspaces.length > PAGE_SIZE;
	const warnings: string[] = [];
	if (tediSchedules.some((result) => result.unavailable))
		warnings.push(
			"Some tedi schedules could not be read. Reload to try again.",
		);
	if (workspaceSchedules.some((result) => result.status === "rejected"))
		warnings.push(
			"Some workspace chat schedules could not be read. Reload to try again.",
		);
	return {
		items: showUsage
			? await withScheduleUsage(context, organizationId, items, usageSources)
			: items,
		nextPage: more ? page + 1 : null,
		warnings,
	};
}
