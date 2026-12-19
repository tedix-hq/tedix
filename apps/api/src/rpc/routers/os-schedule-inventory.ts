import { ORPCError } from "@orpc/server";
import { appTriggerEnabled } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { listTriggeredRuntimeApps } from "@tedix/db/queries/os-workspaces/app-triggers";
import { listOsWorkspaces } from "@tedix/db/queries/os-workspaces/workspaces";
import { listSkillSchedulesPage } from "@tedix/db/queries/skill-schedules/reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { listTediRoster } from "@tedix/db/queries/tedi-roster";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { triggersOf } from "../../services/os-app-triggers";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import { signedInActor } from "./os-schedule-actor";
import { legacyGuestTargets, readChatSchedules } from "./os-schedule-chat";
import { readTediSchedules } from "./os-schedule-tedi";

const PAGE_SIZE = 10;

export async function listAllSchedules(context: BaseContext, page: number) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (!actor && !context.tediId)
		throw createError(ErrorCodes.FORBIDDEN, "Sign in to view schedules");
	const offset = page * PAGE_SIZE;
	const excludedProject = await excludedAgentReviewProjectId(
		context,
		organizationId,
	);
	const tediId = context.tediId;
	const [tedis, skills, apps, workspaces] = await Promise.all([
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
	]);
	const items: OsScheduleRow[] = skills.schedules.map((skill) => ({
		kind: "skill",
		id: skill.skillId,
		name: skill.skillTitle ?? skill.skillId,
		source: "Skill",
		enabled: skill.enabled,
		cron: skill.cron,
		nextRunAt: skill.enabled ? skill.nextFireAt : null,
		canManage: actor !== null && userHoldsPermission(context, "tedis:update"),
	}));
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
		for (const trigger of triggersOf(revision.manifest)) {
			if (trigger.kind !== "schedule") continue;
			const enabled = appTriggerEnabled(trigger, gadget.triggerEnabled);
			items.push({
				kind: "app",
				id: trigger.id,
				gadgetId: gadget.id,
				workspaceId,
				name: trigger.id,
				source: gadget.name,
				enabled,
				cron: trigger.cron,
				nextRunAt: enabled
					? nextSkillScheduleFireAt(trigger.cron, Date.now())
					: null,
				canManage:
					actor !== null &&
					(userHoldsPermission(context, "os:author") ||
						userHoldsPermission(context, "settings:manage")),
			});
		}
	}
	let legacyTargets: Promise<ReadonlySet<string>> | undefined;
	let legacyUnavailable = false;
	const getLegacyTargets = () =>
		(legacyTargets ??= actor
			? legacyGuestTargets(context, organizationId, actor.userId)
					.then((targets) => new Set(targets))
					.catch(() => {
						legacyUnavailable = true;
						return new Set<string>();
					})
			: Promise.resolve(new Set<string>()));
	const [tediSchedules, workspaceSchedules] = await Promise.all([
		Promise.all(
			tedis.data.map((tedi) =>
				readTediSchedules(context, tedi, actor, getLegacyTargets),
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
		workspaces.length > PAGE_SIZE;
	const warnings: string[] = [];
	if (legacyUnavailable || tediSchedules.some((result) => result.unavailable))
		warnings.push(
			"Some tedi schedules could not be read. Reload to try again.",
		);
	if (workspaceSchedules.some((result) => result.status === "rejected"))
		warnings.push(
			"Some workspace chat schedules could not be read. Reload to try again.",
		);
	return {
		items,
		nextPage: more ? page + 1 : null,
		warnings,
	};
}
