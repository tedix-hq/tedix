import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import type { OsWorkspaceSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { personalAccessLevel } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import {
	listOsWorkspacePersonalResources,
	listOsWorkspaceSkillResources,
} from "@tedix/db/queries/os-workspaces/resources";
import { getLatestReportedSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	readRunsAt,
	reportedLastRun,
	SKIPPED_RUN_RESULT_STATUSES,
	schedulePurpose,
	scheduleRunTimes,
} from "../../services/workspace-schedules";
import { requireWorkspace } from "./workspace-guards";
import {
	cancelChatSchedule,
	createChatSchedule,
	listChatSchedules,
	previewChatScheduleCost,
	updateChatSchedule,
} from "./os-schedule-chat";
import { listAllSchedules } from "./os-schedule-inventory";
import {
	cancelTediSchedule,
	controlTediSchedule,
	createTediSchedule,
	updateTediSchedule,
} from "./os-schedule-tedi";
import { createPersonalDelegationLapseCheck } from "../../services/personal-resource-delegation-lapse";
import {
	attachedAccountName,
	chooseAttachedAccount,
	newestLapse,
	ownerSkillGrants,
	parseMetadata,
	personalAccessNeed,
	signedInOwner,
	grantBlockedBy,
} from "./schedule-access";
import {
	link,
	linkFactorySkills,
	MAX_SCHEDULES,
	runNow,
	unlink,
} from "./schedule-actions";
import {
	allowPersonalRead,
	setPersonalAccess,
} from "./schedule-personal-access";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const adminOs = authed.use(AUTHZ.tedisAppsWrite);

const list = readOs.schedules.list.handler(async ({ input, context }) => {
	const workspace = await requireWorkspace(context, input.workspaceId);
	const organizationId = workspace.organizationId;
	const owner = signedInOwner(context, workspace);
	const scope = { organizationId, workspaceId: workspace.id };
	const resources = (
		await listOsWorkspaceSkillResources(coreQueryDb(context.env), scope)
	).slice(0, MAX_SCHEDULES);
	const check = owner
		? createPersonalDelegationLapseCheck(context, {
				organizationId,
				ownerUserId: owner,
			})
		: null;
	const now = new Date();
	const items = await Promise.all(
		resources.map(async (resource): Promise<OsWorkspaceSchedule | null> => {
			const skillId = resource.providerResourceId;
			const [skill, schedule, run] = await Promise.all([
				getSkillEntry(context.db, skillId, organizationId),
				getSkillSchedule(context.db, skillId),
				getLatestReportedSkillRun(context.db, {
					organizationId,
					skillId,
					runtimeEnvironment: context.env.ENVIRONMENT,
					skippedResultStatuses: SKIPPED_RUN_RESULT_STATUSES,
				}),
			]);
			if (!skill) return null;
			const metadata = parseMetadata(resource.metadata);
			const own = schedule?.organizationId === organizationId ? schedule : null;
			const active = own?.enabled ? own : null;
			const times = active
				? scheduleRunTimes(
						active.cron,
						readRunsAt(metadata, skill.content),
						now,
					)
				: { dailyTimes: [], nextRunAt: null };
			const [grants, worker] = await Promise.all([
				owner && check
					? ownerSkillGrants(context, {
							organizationId,
							ownerUserId: owner,
							skill,
							workspaceId: workspace.id,
							check,
						})
					: { live: [], lapsed: [] },
				skill.tediId
					? getTediByIdForOrganization(context.db, skill.tediId, organizationId)
					: undefined,
			]);
			// A skill can read several accounts; show the one that needs its owner.
			const lapse = newestLapse(grants);
			const lapsedNeed = lapse
				? await personalAccessNeed(
						context,
						organizationId,
						skill,
						lapse.row.providerId,
					)
				: null;
			const need =
				lapsedNeed ??
				(await personalAccessNeed(context, organizationId, skill));
			const grant = need
				? grants.live.find((row) => row.providerId === need.providerId)
				: undefined;
			return {
				resourceId: resource.id,
				skillId,
				name: resource.name,
				purpose: schedulePurpose(metadata, skill),
				enabled: active !== null,
				// A paused schedule keeps its cron; null means no schedule at all.
				cron: own?.cron ?? null,
				...times,
				lastRun: reportedLastRun(run),
				personalRead: need
					? {
							providerId: need.providerId,
							providerName: need.providerName,
							workerName:
								need.providerId === SESSION_ACTIVITY_RESOURCE.providerId
									? (worker?.displayName ?? worker?.name)
									: undefined,
							toolIds: need.tools.map((tool) => tool.toolId),
							grantId: grant?.id ?? null,
							blockedBy: grant
								? await grantBlockedBy(context, grant, skill)
								: [],
							level: grant ? personalAccessLevel(grant.operations) : "none",
							canAllow: owner !== null,
							lapsed:
								lapse && lapsedNeed && check && owner
									? {
											grantId: lapse.row.id,
											reason: lapse.reason,
											level:
												personalAccessLevel(lapse.row.operations) === "organise"
													? "organise"
													: "read",
											accountName: await attachedAccountName(
												check,
												chooseAttachedAccount(
													await listOsWorkspacePersonalResources(
														coreQueryDb(context.env),
														{
															...scope,
															personalOwnerUserId: owner,
															providerId: lapsedNeed.providerId,
														},
													),
													{
														ownerUserId: owner,
														need: lapsedNeed,
														preferredResourceId: lapse.row.resourceId,
													},
												),
											),
										}
									: null,
						}
					: null,
				tediName: worker ? (worker.displayName ?? worker.name) : null,
				tediId: worker?.id ?? null,
				hasWorkflow: Boolean(
					(skill.files as Record<string, string> | null)?.[
						"scripts/workflow.ts"
					],
				),
			};
		}),
	);
	return {
		items: items.filter((item): item is OsWorkspaceSchedule => item !== null),
	};
});

export const osWorkspaceScheduleProcedures = {
	list,
	listAll: readOs.schedules.listAll.handler(({ context, input }) =>
		listAllSchedules(context, input.page),
	),
	cancelTedi: readOs.schedules.cancelTedi.handler(({ context, input }) =>
		cancelTediSchedule(context, input),
	),
	controlTedi: readOs.schedules.controlTedi.handler(({ context, input }) =>
		controlTediSchedule(context, input),
	),
	createTedi: adminOs.schedules.createTedi.handler(({ context, input }) =>
		createTediSchedule(context, input),
	),
	updateTedi: adminOs.schedules.updateTedi.handler(({ context, input }) =>
		updateTediSchedule(context, input),
	),
	listChat: readOs.schedules.listChat.handler(({ context, input }) =>
		listChatSchedules(context, input),
	),
	previewChatCost: readOs.schedules.previewChatCost.handler(
		({ context, input }) => previewChatScheduleCost(context, input),
	),
	createChat: authed.schedules.createChat
		.use(withAuthorization("os:read", "apps:write"))
		.handler(({ context, input }) => createChatSchedule(context, input)),
	updateChat: readOs.schedules.updateChat.handler(({ context, input }) =>
		updateChatSchedule(context, input),
	),
	cancelChat: readOs.schedules.cancelChat.handler(({ context, input }) =>
		cancelChatSchedule(context, input),
	),
	allowPersonalRead,
	setPersonalAccess,
	runNow,
	link,
	unlink,
	linkFactorySkills,
};
