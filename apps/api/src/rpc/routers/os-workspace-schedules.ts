import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	isWorkspaceSkillResource,
	type OsWorkspaceSchedule,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { personalAccessLevel } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import { getLatestReportedSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { AUTHZ } from "../orpc-authorization";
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
import { cancelChatSchedule } from "./os-schedule-chat";
import { listAllSchedules } from "./os-schedule-inventory";
import {
	cancelTediSchedule,
	createTediSchedule,
	updateTediSchedule,
} from "./os-schedule-tedi";
import {
	ownerSkillGrants,
	parseMetadata,
	personalAccessNeed,
	signedInOwner,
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
	const resources = (
		await listOsWorkspaceResources(coreQueryDb(context.env), {
			organizationId,
			workspaceId: workspace.id,
			status: "active",
			limit: 200,
		})
	)
		.filter(isWorkspaceSkillResource)
		.slice(0, MAX_SCHEDULES);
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
			const [need, worker] = await Promise.all([
				personalAccessNeed(context, organizationId, skill),
				skill.tediId
					? getTediByIdForOrganization(context.db, skill.tediId, organizationId)
					: undefined,
			]);
			const grant =
				need && owner
					? (
							await ownerSkillGrants(context, {
								organizationId,
								ownerUserId: owner,
								skill,
								workspaceId: workspace.id,
								providerId: need.providerId,
							})
						)[0]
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
							level: grant ? personalAccessLevel(grant.operations) : "none",
							canAllow: owner !== null,
						}
					: null,
				tediName: worker ? (worker.displayName ?? worker.name) : null,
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
	createTedi: adminOs.schedules.createTedi.handler(({ context, input }) =>
		createTediSchedule(context, input),
	),
	updateTedi: adminOs.schedules.updateTedi.handler(({ context, input }) =>
		updateTediSchedule(context, input),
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
