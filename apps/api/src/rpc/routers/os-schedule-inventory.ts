import { ORPCError } from "@orpc/server";
import { appTriggerEnabled } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { getMemberAccessByUserId } from "@tedix/db/queries/organization-members";
import { listTriggeredRuntimeApps } from "@tedix/db/queries/os-workspaces/gadgets";
import { listOsWorkspaces } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	listProviderEventSubscriptions,
	listSentProviderEventDeliveries,
} from "@tedix/db/queries/provider-events";
import { listSkillSchedulesPage } from "@tedix/db/queries/skill-schedules";
import {
	getTediByIdForOrganization,
	listTediRoster,
} from "@tedix/db/queries/tedis";
import type { Tedi } from "@tedix/db/schema/tedis";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { triggersOf } from "../../services/os-app-triggers";
import {
	checkInDeliveryId,
	hasWakeOnceCheckIn,
} from "../../services/provider-events/check-in";
import { requireWorkspaceCollaboratorAccess } from "../../services/os-workspace-collaborators";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import { type PersonChatsRuntime } from "../../services/workspace-recent-chats";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import { agentAdminFetch } from "./tedis/runtime-admin";

const PAGE_SIZE = 10;
const RUNTIME_TIMEOUT_MS = 5_000;

type WorkspaceScope = { organizationId: string; workspaceId: string };
type ChatRuntime = Pick<PersonChatsRuntime, "listPersonChats"> & {
	listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
	): Promise<Array<{ id: string; text: string; nextRunAt: string }>>;
	cancelPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
	): Promise<{ removed: boolean }>;
};

function chatRuntime(context: BaseContext) {
	return context.env.WORKSPACE_RUNTIME as unknown as ChatRuntime;
}

/** Older guest reminders recorded only a hash of the caller and chat. */
async function legacyGuestTargets(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	const runtime = chatRuntime(context);
	if (!runtime) return [];
	const chats = await runtime.listPersonChats({ organizationId, userId }, 200);
	return Promise.all(
		chats.map(
			async (chat) =>
				`workspace-reminder:${await sha256Hex(JSON.stringify([userId, chat.workspaceId, chat.conversationId]))}`,
		),
	);
}

async function signedInActor(context: BaseContext, organizationId: string) {
	const userId =
		context.authType === "user" &&
		!context.tediId &&
		!context.browserAgentSeat &&
		!context.externalAgentPrincipalId
			? context.user?.sub
			: undefined;
	if (!userId) return null;
	const member = await getMemberAccessByUserId(
		coreQueryDb(context.env),
		organizationId,
		userId,
	);
	return {
		userId,
		memberId: member?.status === "active" ? member.userId : null,
	};
}

function ownsTedi(
	actor: Awaited<ReturnType<typeof signedInActor>>,
	tedi: Tedi,
) {
	return Boolean(
		actor &&
		(tedi.ownerUserId === actor.userId ||
			tedi.descopeUserId === actor.userId ||
			(actor.memberId && tedi.ownerUserId === actor.memberId)),
	);
}

export function projectTediSchedule(
	raw: unknown,
	tedi: Pick<Tedi, "id" | "name" | "displayName">,
	actor: {
		userId: string;
		ownsTedi: boolean;
		legacyTargets?: ReadonlySet<string>;
	} | null,
	isSelf: boolean,
): OsScheduleRow | null {
	if (
		!isRecord(raw) ||
		raw.callback !== "onCronFire" ||
		typeof raw.id !== "string"
	)
		return null;
	const target = typeof raw.sessionTarget === "string" ? raw.sessionTarget : "";
	const guest = target.startsWith("workspace-reminder:");
	const reminder = isRecord(raw.guestReminder) ? raw.guestReminder : null;
	const ownedGuest =
		actor &&
		(reminder
			? reminder.userId === actor.userId
			: actor.legacyTargets?.has(target));
	if (guest ? !ownedGuest : !actor?.ownsTedi && !isSelf) return null;
	const name = guest ? (reminder?.text ?? "Reminder from chat") : raw.name;
	return {
		kind: "tedi",
		id: raw.id,
		tediId: tedi.id,
		name: typeof name === "string" && name ? name : "Scheduled task",
		source: tedi.displayName ?? tedi.name,
		enabled: true,
		cron: typeof raw.expr === "string" ? raw.expr : null,
		nextRunAt: typeof raw.nextRunAt === "string" ? raw.nextRunAt : null,
		canManage: actor !== null && raw.source !== "template",
	};
}

const EVENT_NAMES: Record<string, string> = {
	github_webhook: "New pull request",
	gmail_inbox: "New email",
	slack_channel: "New channel message",
	mcp_events: "App event",
};

/** Provider event triggers of one tedi, including completed check-in wakes. */
async function readTediEventTriggers(
	context: BaseContext,
	tedi: Tedi,
	actor: Awaited<ReturnType<typeof signedInActor>>,
): Promise<OsScheduleRow[]> {
	if (!ownsTedi(actor, tedi) && context.tediId !== tedi.id) return [];
	const rows = await listProviderEventSubscriptions(
		context.db,
		tedi.organizationId,
		{ tediId: tedi.id },
	);
	const deliveryIds = await Promise.all(
		rows.filter(hasWakeOnceCheckIn).map(checkInDeliveryId),
	);
	const wakes = await listSentProviderEventDeliveries(
		context.db,
		tedi.organizationId,
		deliveryIds,
	);
	const sentAtByTrigger = new Map(
		wakes.map((wake) => [wake.subscriptionId, wake.sentAt]),
	);
	return rows
		.filter((row) => row.status !== "disabled" || sentAtByTrigger.has(row.id))
		.map((row) => ({
			kind: "event",
			id: row.id,
			tediId: tedi.id,
			name: EVENT_NAMES[row.adapter] ?? row.adapter,
			source: tedi.displayName ?? tedi.name,
			filter: row.resourceKey,
			checkInWakeAt: sentAtByTrigger.get(row.id) ?? undefined,
			enabled: row.status === "active",
			cron: null,
			nextRunAt: null,
			canManage: false,
		}));
}

async function readTediSchedules(
	context: BaseContext,
	tedi: Tedi,
	actor: Awaited<ReturnType<typeof signedInActor>>,
	getLegacyTargets: () => Promise<ReadonlySet<string>>,
) {
	const result = await agentAdminFetch(context, tedi, "/__admin/schedules", {
		method: "GET",
		timeoutMs: RUNTIME_TIMEOUT_MS,
	});
	const body =
		"ok" in result && result.ok && isRecord(result.json) ? result.json : null;
	const schedules =
		body?.ok === true && Array.isArray(body.schedules) ? body.schedules : null;
	const owner = ownsTedi(actor, tedi);
	const legacyTargets =
		actor &&
		schedules?.some(
			(raw: unknown) =>
				isRecord(raw) &&
				typeof raw.sessionTarget === "string" &&
				raw.sessionTarget.startsWith("workspace-reminder:") &&
				raw.guestReminder == null,
		)
			? await getLegacyTargets()
			: undefined;
	const events = await readTediEventTriggers(context, tedi, actor).catch(
		(): OsScheduleRow[] => [],
	);
	return {
		unavailable: !schedules || Boolean(body?.error),
		items: events.concat(
			(schedules ?? []).flatMap((raw) => {
				const row = projectTediSchedule(
					raw,
					tedi,
					actor && { userId: actor.userId, ownsTedi: owner, legacyTargets },
					context.tediId === tedi.id,
				);
				return row ? [row] : [];
			}),
		),
	};
}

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
					workspaces.slice(0, PAGE_SIZE).map(async (workspace) => {
						if (!(await canOpenChat(context, organizationId, workspace.id)))
							return [];
						const rows = await chatRuntime(context).listPersonSchedules(
							{ organizationId, workspaceId: workspace.id },
							actor.userId,
						);
						return rows.map((row): OsScheduleRow => ({
							kind: "chat",
							id: row.id,
							workspaceId: workspace.id,
							name: row.text,
							source: workspace.name,
							enabled: true,
							cron: null,
							nextRunAt: row.nextRunAt,
							canManage: true,
						}));
					}),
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

async function canOpenChat(
	context: BaseContext,
	organizationId: string,
	workspaceId: string,
) {
	try {
		const { workspace } = await requireWorkspaceCollaboratorAccess(
			context,
			workspaceId,
			"app.chat",
		);
		return (
			workspace.organizationId === organizationId &&
			workspace.status === "active"
		);
	} catch (error) {
		if (
			error instanceof ORPCError &&
			["NOT_FOUND", "FORBIDDEN"].includes(error.code)
		)
			return false;
		throw error;
	}
}

export async function cancelChatSchedule(
	context: BaseContext,
	input: { workspaceId: string; id: string },
) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (
		!actor ||
		!(await canOpenChat(context, organizationId, input.workspaceId))
	)
		throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	return chatRuntime(context).cancelPersonSchedule(
		{ organizationId, workspaceId: input.workspaceId },
		actor.userId,
		input.id,
	);
}

export async function cancelTediSchedule(
	context: BaseContext,
	input: { tediId: string; id: string },
) {
	const organizationId = requireOrgId(context);
	const actor = await signedInActor(context, organizationId);
	if (!actor)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can cancel a tedi schedule",
		);
	const tedi = await getTediByIdForOrganization(
		context.db,
		input.tediId,
		organizationId,
	);
	if (!tedi) throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	const legacySessionTargets = await legacyGuestTargets(
		context,
		organizationId,
		actor.userId,
	).catch(() => []);
	const result = await agentAdminFetch(
		context,
		tedi,
		"/__admin/schedules/cancel",
		{
			method: "POST",
			body: {
				id: input.id,
				userId: actor.userId,
				ownsTedi: ownsTedi(actor, tedi),
				legacySessionTargets,
			},
			timeoutMs: RUNTIME_TIMEOUT_MS,
		},
	);
	if ("status" in result && result.status === 404)
		throw createError(ErrorCodes.NOT_FOUND, "Schedule not found");
	if ("status" in result && result.status === 409)
		throw createError(ErrorCodes.CONFLICT, "This schedule is protected");
	if (
		!("ok" in result) ||
		!result.ok ||
		!isRecord(result.json) ||
		typeof result.json.removed !== "boolean"
	)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The tedi scheduler is unavailable",
		);
	return { removed: result.json.removed };
}
