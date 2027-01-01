import { createRouterClient } from "@orpc/server";
import type {
	HandoverItem,
	RemovalSchedule,
	RemovalScheduleChange,
	UncheckedScheduleHost,
} from "@tedix/api-contract/schemas/member-removal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { tediRepeat } from "@tedix/api-contract/utils/task-repeat";
import {
	listMemberRemovalScheduleHosts,
	readMemberRemovalInventory,
} from "@tedix/db/queries/member-removal";
import {
	getOsWorkspacesByIds,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { excludedAgentReviewProjectId } from "../../services/agent-review-access";
import { resolveOsWorkspaceContentViewer } from "../../services/os-workspace-visibility";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";
import { auditActor, emitAuditEvent } from "../audit-helpers";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { userHoldsPermission } from "../orpc-authorization";
import { skillsPauseSchedule } from "./cognitive-skill-schedule";
import { agentAdminFetch } from "./tedis/runtime-admin";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";
import { updateSpecificationProcedure } from "./work-items/work-item-update-specification";

type Scope = { organizationId: string; memberId: string; userIds: string[] };
type RuntimeSchedule = RemovalSchedule & { author: string };
type CoreSchedules = Awaited<
	ReturnType<typeof readMemberRemovalInventory>
>["personSchedules"];

function directUser(context: BaseContext) {
	return context.authType === "user" &&
		!context.tediId &&
		!context.ownerHostSessionId &&
		!context.browserAgentSeat &&
		!context.externalAgentPrincipalId &&
		!context.externalAgentSessionId &&
		!context.externalAgentClientRecordId
		? context.user?.sub
		: undefined;
}

async function readScheduleHost(context: BaseContext, host: { slug: string }) {
	try {
		const result = await agentAdminFetch(context, host, "/__admin/schedules", {
			method: "GET",
			timeoutMs: 5_000,
		});
		if ("failure" in result) {
			const reasons = {
				no_provisioning_config: "No runtime is configured",
				secrets_master_key_unavailable: "Runtime authentication is unavailable",
				timeout: "The runtime did not respond in time",
				transport_failure: "The runtime could not be reached",
			};
			return { reason: reasons[result.failure] };
		}
		if (!result.ok)
			return { reason: `The runtime returned HTTP ${result.status}` };
		const body = result.json;
		if (!isRecord(body) || body.ok !== true || !Array.isArray(body.schedules)) {
			return { reason: "The runtime did not return a schedule list" };
		}
		return {
			schedules: body.schedules as unknown[],
			reason:
				body.error || body.scheduleError
					? "The runtime could not read all schedules"
					: undefined,
		};
	} catch {
		return { reason: "The runtime schedule request failed" };
	}
}

/** Keep private chat prompts and titles with their owner. The schedule ID
 * distinguishes recurring tasks when one chat has more than one. */
export async function readRepeatingTasks(
	context: BaseContext,
	{ organizationId, userIds }: Pick<Scope, "organizationId" | "userIds">,
) {
	const inherited: Omit<HandoverItem, "newOwner">[] = [];
	const details: RuntimeSchedule[] = [];
	const uncheckedScheduleHosts: UncheckedScheduleHost[] = [];
	let needsAuthorization = 0;
	if (userIds.length === 0)
		return { inherited, details, needsAuthorization, uncheckedScheduleHosts };
	const hosts = await listMemberRemovalScheduleHosts(
		context.db,
		organizationId,
	);
	for (let offset = 0; offset < hosts.length; offset += 6) {
		await Promise.all(
			hosts.slice(offset, offset + 6).map(async (host) => {
				const { schedules, reason } = await readScheduleHost(context, host);
				if (reason) uncheckedScheduleHosts.push({ slug: host.slug, reason });
				for (const job of schedules ?? []) {
					if (
						!isRecord(job) ||
						job.callback !== "onCronFire" ||
						(job.kind !== "cron" && job.kind !== "every") ||
						job.source === "template" ||
						(typeof job.expiresAt === "string" &&
							Date.parse(job.expiresAt) <= Date.now())
					)
						continue;
					const title =
						host.scope === "organization" &&
						typeof job.name === "string" &&
						job.name
							? job.name
							: "Scheduled tedi task";
					if (typeof job.scheduledBy === "string") {
						if (!userIds.includes(job.scheduledBy)) continue;
						if (job.paused !== true) needsAuthorization++;
						if (typeof job.id !== "string" || !job.id) continue;
						details.push({
							schedule: { kind: "tedi", host: host.slug, id: job.id },
							title,
							source:
								host.scope === "organization"
									? host.name
									: `Personal tedi · ${job.id.slice(-8)}`,
							author: job.scheduledBy,
							status: job.paused === true ? "paused" : "needs_authorization",
							nextRunAt:
								job.paused !== true &&
								host.status === "active" &&
								typeof job.nextRunAt === "string" &&
								(typeof job.expiresAt !== "string" ||
									job.nextRunAt < job.expiresAt)
									? job.nextRunAt
									: null,
							canAuthorize:
								host.status === "active" &&
								host.scope === "organization" &&
								userHoldsPermission(context, "tedis:update"),
						});
					} else if (
						host.ownerUserId &&
						userIds.includes(host.ownerUserId) &&
						typeof job.id === "string"
					) {
						inherited.push({
							kind: "repeatingTask",
							id: `${host.slug}:${job.id}`,
							title,
						});
					}
				}
			}),
		);
	}

	const runtime = requireWorkspaceRuntime(context.env);
	for (const userId of userIds) {
		const workspaceIds = await runtime.listPersonChatWorkspaces({
			organizationId,
			userId,
		});
		for (let offset = 0; offset < workspaceIds.length; offset += 6) {
			await Promise.all(
				workspaceIds.slice(offset, offset + 6).map(async (workspaceId) => {
					const rows = await runtime.listPersonSchedules(
						{ organizationId, workspaceId },
						userId,
					);
					for (const row of rows) {
						if (row.repeatMinutes === null && row.calendarRepeat === null)
							continue;
						if (!row.paused) needsAuthorization++;
						if (!row.id) continue;
						details.push({
							schedule: { kind: "chat", host: workspaceId, id: row.id },
							title:
								row.kind === "reminder"
									? "Repeating chat reminder"
									: "Repeating chat task",
							source: `Private chat · ${row.id.slice(-8)}`,
							author: userId,
							status: row.paused ? "paused" : "needs_authorization",
							nextRunAt: row.paused ? null : row.nextRunAt,
							canAuthorize: false,
						});
					}
				}),
			);
		}
	}
	uncheckedScheduleHosts.sort((a, b) => a.slug.localeCompare(b.slug));
	return { inherited, details, needsAuthorization, uncheckedScheduleHosts };
}

export async function removalScheduleDetails(
	context: BaseContext,
	organizationId: string,
	personSchedules: CoreSchedules,
	runtime: RuntimeSchedule[],
	departingIds: string[],
): Promise<RemovalSchedule[]> {
	const subject = directUser(context);
	const canAuthorize = Boolean(
		subject &&
		!departingIds.includes(subject) &&
		(!context.userId || !departingIds.includes(context.userId)),
	);
	const work = personSchedules.filter(({ kind }) => kind === "work");
	const [workspaces, viewer, excluded] = work.length
		? await Promise.all([
				getOsWorkspacesByIds(context.db, {
					organizationId,
					workspaceIds: work.flatMap(({ workspaceId }) =>
						workspaceId ? [workspaceId] : [],
					),
				}),
				resolveOsWorkspaceContentViewer(context),
				excludedAgentReviewProjectId(context, organizationId),
			])
		: ([new Map(), null, null] as const);
	const core = personSchedules.map(
		({
			kind,
			id,
			title,
			paused,
			nextRunAt,
			workspaceId,
			projectId,
		}): RemovalSchedule => {
			const workspace = workspaceId ? workspaces.get(workspaceId) : undefined;
			const readable =
				(!projectId || projectId !== excluded) &&
				(!workspaceId ||
					Boolean(
						workspace && viewer && isOsWorkspaceVisibleTo(workspace, viewer),
					));
			return {
				schedule: { kind, id },
				title: readable ? title : "Private repeating task",
				source: kind === "skill" ? "Skill schedule" : "Repeating Work",
				status: paused ? "paused" : "needs_authorization",
				nextRunAt: paused ? null : nextRunAt,
				canAuthorize: kind === "work" && readable && canAuthorize,
			};
		},
	);
	return [
		...core,
		...runtime.map(({ author: _, ...row }) => ({
			...row,
			canAuthorize: row.canAuthorize && canAuthorize,
		})),
	].sort(
		(a, b) =>
			a.title.localeCompare(b.title) ||
			a.schedule.id.localeCompare(b.schedule.id),
	);
}

function changedSchedule() {
	return createError(
		ErrorCodes.CONFLICT,
		"This repeating task changed. Check the removal preview again.",
	);
}

export async function changeRemovalSchedule(
	context: BaseContext,
	scope: Scope,
	change: RemovalScheduleChange,
) {
	const { organizationId, memberId, userIds } = scope;
	const { kind, id, host } = change.schedule;
	const authorizing = change.action === "authorize";
	const subject = directUser(context);
	let canonical: string | undefined;
	if (authorizing) {
		if (!subject || userIds.includes(subject))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A different colleague must sign in to authorize this task.",
			);
		canonical = await requireOwnerAdminWorkItemAuthor(
			context,
			organizationId,
			"Authorizing a repeating task",
		);
		if (userIds.includes(canonical))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A different colleague must sign in to authorize this task.",
			);
	}

	const core = kind === "skill" || kind === "work";
	const [personSchedules, runtime] = core
		? [
				(await readMemberRemovalInventory(context.db, scope)).personSchedules,
				[],
			]
		: [[], (await readRepeatingTasks(context, scope)).details];
	const entries = await removalScheduleDetails(
		context,
		organizationId,
		personSchedules,
		runtime,
		userIds,
	);
	const row = entries.find(
		(item) =>
			item.schedule.kind === kind &&
			item.schedule.id === id &&
			item.schedule.host === host,
	);
	if (!row) throw changedSchedule();
	if (authorizing && (!row.canAuthorize || row.status === "paused"))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"This task must be paused. Set it up separately with an account that has access.",
		);
	if (!authorizing && row.status === "paused") return row;

	let nextRunAt: string | null = null;
	let paused = !authorizing;
	if (kind === "work") {
		const item = await getWorkItemById(context.db, id, organizationId);
		const rule = item && tediRepeat(item);
		if (
			!item ||
			!rule ||
			(authorizing && rule.paused) ||
			!["proposed", "accepted"].includes(item.disposition) ||
			typeof item.metadata?.repeatsSetBy !== "string" ||
			!userIds.includes(item.metadata.repeatsSetBy)
		)
			throw changedSchedule();
		const client = createRouterClient(
			{ update: updateSpecificationProcedure },
			{ context },
		);
		const updated = await client.update({
			id,
			expectedWorkItemVersion: item.version,
			planning: authorizing
				? { repeats: rule.repeat, repeatsPaused: null }
				: { repeatsPaused: true },
		});
		if (authorizing) {
			if (updated.metadata?.repeatsSetBy !== canonical) throw changedSchedule();
			nextRunAt = updated.startAt ?? null;
		}
	} else if (kind === "skill") {
		const client = createRouterClient(
			{ pause: skillsPauseSchedule },
			{ context },
		);
		const result = await client.pause({ id, organizationId });
		if (result.scheduleEnabled) throw changedSchedule();
	} else {
		const target = runtime.find(
			(item) =>
				item.schedule.kind === kind &&
				item.schedule.id === id &&
				item.schedule.host === host,
		);
		if (!host || !target) throw changedSchedule();
		if (kind === "chat") {
			const result = await requireWorkspaceRuntime(
				context.env,
			).changePersonSchedule(
				{ organizationId, workspaceId: host },
				target.author,
				id,
				{ action: "pause" },
			);
			if (!result.updated) throw changedSchedule();
		} else {
			if (authorizing && !change.instructions)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Enter the instructions to run with your account.",
				);
			const result = await agentAdminFetch(
				context,
				{ slug: host },
				"/__admin/schedules/offboarding",
				{
					method: "POST",
					timeoutMs: 5_000,
					body: {
						id,
						action: change.action,
						expectedScheduledBy: target.author,
						...(authorizing
							? { scheduledBy: subject, instructions: change.instructions }
							: {}),
					},
				},
			);
			if (
				!("ok" in result) ||
				!result.ok ||
				!isRecord(result.json) ||
				result.json.ok !== true
			)
				throw createError(
					ErrorCodes.CONFLICT,
					"The tedi did not save the change. Check the schedule and try again.",
				);
			paused = result.json.paused === true || !authorizing;
			if (authorizing && !paused && typeof result.json.nextRunAt === "string")
				nextRunAt = result.json.nextRunAt;
		}
	}
	const result: RemovalSchedule = {
		...row,
		status: paused ? "paused" : "authorized",
		canAuthorize: false,
		nextRunAt,
	};
	const actor = auditActor(context);
	await emitAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: authorizing
			? "member.schedule_reauthorized"
			: "member.schedule_paused",
		resourceType: "organization_member",
		resourceId: memberId,
		metadata: {
			...actor.actorMetadata,
			schedule: personSchedules.some(
				(entry) =>
					entry.id === id &&
					entry.kind === "work" &&
					(entry.workspaceId || entry.projectId),
			)
				? { ...result, title: "Repeating Work task" }
				: result,
		},
	});
	return result;
}
