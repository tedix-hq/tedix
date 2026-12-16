import { z } from "zod";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access";
import { getOsWorkspaceProject } from "@tedix/db/queries/os-workspaces/projects";
import {
	listOsWorkspaceResources,
	listOsWorkspaceSkillLinkCandidates,
} from "@tedix/db/queries/os-workspaces/resources";
import { isWorkspaceSkillResource } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	LIVE_WORK_ATTEMPT_RUNTIME_STATES,
	listLatestWorkAttemptSummaries,
	listLiveWorkAttemptHolders,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import {
	getDispatcherHealthSettings,
	listDispatcherHealthReports,
} from "@tedix/db/queries/work-items/dispatcher-health";
import { listWorkItemReadinessProjection } from "@tedix/db/queries/work-items/readiness-projection";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { listWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import {
	addWorkItemComment,
	listRecentWorkItemComments,
} from "@tedix/db/queries/work-items/comments";
import {
	getProjectByIdForOrganization,
	listActiveProjectsForOrganization,
} from "@tedix/db/queries/projects";
import type { Project } from "@tedix/db/schema/projects";
import { listFactoryHealth } from "@tedix/db/queries/factories/health";
import { factoryTimestampMs } from "@tedix/db/queries/factories/verdict";
import { listWorkflowRunEpochEvidence } from "@tedix/db/queries/skill-run-epochs";
import { getMemberAccessByUserId } from "@tedix/db/queries/organization-members";
import { canOperateProjectWork } from "@tedix/api-contract/schemas/work-specification-policy";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import {
	getWorkItemById,
	listOpenWorkItemsAcrossProjects,
	listWorkItemsPage,
} from "@tedix/db/queries/work-items/work-item-reads";
import type { TrackWorkDraft } from "@tedix/api-contract/schemas/workspace-work-chat";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import {
	WORK_ITEM_DISPOSITION_VALUES,
	WORK_ITEM_KIND_VALUES,
	WORK_ITEM_PRIORITY_VALUES,
	type WorkItem,
	type WorkItemDisposition,
	type WorkItemKind,
	type WorkItemPriority,
} from "@tedix/db/schema/work-items";
import type {
	CreateWorkInput,
	FactoryHealthReport,
	RunnerHealthReport,
	OpenWorkList,
	WorkItemDetail,
	WorkItemSummary,
	WorkListOptions,
	WorkspaceSnapshot,
} from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";

interface WorkHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "actorKind"
		| "agentTurnId"
		| "answeringTediId"
		| "conversationId"
		| "core"
		| "organizationId"
		| "personScope"
		| "workspaceFiles"
		| "workspaceId"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
	workspace: () => Promise<WorkspaceSnapshot>;
}

export async function runActor(host: {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "agentTurnId"
		| "conversationId"
		| "core"
		| "organizationId"
		| "workspaceId"
	>;
}) {
	const { actingUserId, conversationId, agentTurnId } = host.deps;
	if (
		!actingUserId ||
		!conversationId ||
		!agentTurnId ||
		!operationAllowed(
			await readWorkspaceRuntimeRole(host.deps.core, host.deps, {
				actorKind: "user",
				actorId: actingUserId,
			}),
			"app.chat",
		)
	)
		throw new Error(
			"A person with build access must request this in workspace chat",
		);
	return {
		actor: { type: "user" as const, id: actingUserId },
		sourceSessionKey:
			"workspace:" + host.deps.workspaceId + ":" + conversationId,
		agentTurnId,
	};
}

export const OPERATOR_REFUSAL =
	"Accepting a task in that project needs an organization owner or admin, or a member the project names as an operator";

const WHICH_PROJECT = "Which project is this for?";

/** The refusal when a project must be named: up to 10 candidates. */
export function whichProject(candidates: Project[]) {
	const listed = candidates
		.slice(0, 10)
		.map((project) => `${project.key} ${project.name} (${project.id})`)
		.join("; ");
	return candidates.length
		? `${WHICH_PROJECT} Ask the person and pass its projectId. Candidates${candidates.length > 10 ? ` (10 of ${candidates.length})` : ""}: ${listed}`
		: `${WHICH_PROJECT} Ask the person; env.work.listProjects() lists the projects they may use.`;
}

function workSummary(item: WorkItem): WorkItemSummary {
	return {
		id: item.id,
		title: item.title,
		disposition: item.disposition,
		workKind: item.workKind,
		priority: item.priority ?? null,
		projectId: item.projectId ?? null,
		updatedAt: item.updatedAt ?? item.createdAt,
	};
}

/**
 * The projects this turn's Work reaches: null for every project of the
 * organization. That needs a turn the person sent in a workspace only
 * they can open, and an active membership: the API's rule for reading
 * the board. Otherwise only the workspace's linked projects.
 */
export async function workProjectIds(
	host: Pick<WorkHost, "workspace"> & {
		deps: Pick<
			TenantDataPortDeps,
			"actingUserId" | "core" | "organizationId" | "personScope"
		>;
	},
): Promise<string[] | null> {
	const { projectIds } = await host.workspace();
	const userId = host.deps.personScope ? host.deps.actingUserId : null;
	if (!userId) return projectIds;
	const member = await getMemberAccessByUserId(
		host.deps.core,
		host.deps.organizationId,
		userId,
	);
	return member?.status === "active" ? null : projectIds;
}

export async function listWork(host: WorkHost, options: WorkListOptions = {}) {
	const projectIds = await workProjectIds(host);
	if (
		options.projectId &&
		projectIds &&
		!projectIds.includes(options.projectId)
	)
		throw new Error("That project is not linked to this workspace");
	const disposition = options.disposition;
	if (
		disposition &&
		!(WORK_ITEM_DISPOSITION_VALUES as readonly string[]).includes(disposition)
	)
		throw new Error(
			`disposition is one of ${WORK_ITEM_DISPOSITION_VALUES.join(", ")}`,
		);
	const query = options.query?.trim().toLowerCase() || undefined;
	const projects = options.projectId
		? [options.projectId]
		: (projectIds ?? [undefined]);
	const limit = Math.min(Math.max(options.limit ?? 100, 1), 100);
	const pages = await Promise.all(
		projects.map((projectId) =>
			listWorkItemsPage(host.deps.core, {
				orgId: host.deps.organizationId,
				...(projectId ? { projectId } : {}),
				...(disposition
					? { disposition: disposition as WorkItemDisposition }
					: {}),
				...(query ? { titleContains: query } : {}),
				limit,
			}),
		),
	);
	return pages
		.flatMap((page) => page.data)
		.map(workSummary)
		.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
		.slice(0, limit);
}

/** Active projects the answering tedi leads; none when no tedi answers. */
export function ledProjects(
	host: { deps: Pick<TenantDataPortDeps, "answeringTediId"> },
	projects: Project[],
) {
	const tediId = host.deps.answeringTediId;
	return tediId
		? projects.filter((project) => project.leadTediId === tediId)
		: [];
}

export async function listOpenWork(
	host: WorkHost,
	options: { projectId?: string; query?: string } = {},
): Promise<OpenWorkList> {
	const [projectIds, { projectIds: linked }, active] = await Promise.all([
		workProjectIds(host),
		host.workspace(),
		listActiveProjectsForOrganization(host.deps.core, host.deps.organizationId),
	]);
	let covers: OpenWorkList["covers"];
	let scope: string[];
	if (options.projectId) {
		if (projectIds && !projectIds.includes(options.projectId))
			throw new Error("That project is not linked to this workspace");
		covers = "project";
		scope = [options.projectId];
	} else if (projectIds) {
		covers = "linked_projects";
		scope = projectIds;
	} else {
		const led = ledProjects(host, active);
		[covers, scope] = led.length
			? ["led_projects", led.map((project) => project.id)]
			: linked.length
				? ["linked_projects", linked]
				: ["active_projects", active.map((project) => project.id)];
	}
	scope = scope.slice(0, 80);
	const { items, counts } = await listOpenWorkItemsAcrossProjects(
		host.deps.core,
		{
			orgId: host.deps.organizationId,
			projectIds: scope,
			titleContains: options.query?.trim().toLowerCase() || undefined,
			limit: covers === "project" ? 100 : 30,
		},
	);
	const byId = new Map(active.map((project) => [project.id, project]));
	const open = new Map(counts.map((row) => [row.projectId, row.open]));
	return {
		covers,
		items: items.map((item) => {
			const project = item.projectId ? byId.get(item.projectId) : undefined;
			return {
				...workSummary(item),
				projectKey: project?.key ?? null,
				projectName: project?.name ?? null,
			};
		}),
		projects: scope.flatMap((id) => {
			const project = byId.get(id);
			return project
				? [
						{
							id,
							key: project.key,
							name: project.name,
							open: open.get(id) ?? 0,
						},
					]
				: [];
		}),
	};
}

/** A Work Item reachable with this conversation's current project scope. */
export async function workForChat(host: WorkHost, workItemId: string) {
	const [item, projectIds] = await Promise.all([
		getWorkItemById(host.deps.core, workItemId, host.deps.organizationId),
		workProjectIds(host),
	]);
	if (
		!item ||
		(projectIds && (!item.projectId || !projectIds.includes(item.projectId)))
	)
		return null;
	return item;
}

async function reachableWork(host: WorkHost, workItemId: string) {
	const item = await workForChat(host, workItemId);
	if (!item)
		throw new Error("No Work Item with this id is reachable from this chat");
	return item;
}

export async function getWork(
	host: WorkHost,
	workItemId: string,
): Promise<WorkItemDetail> {
	await runActor(host);
	const item = await reachableWork(host, workItemId);
	const [project, comments, attempts, evidence, tedis] = await Promise.all([
		item.projectId
			? getProjectByIdForOrganization(
					host.deps.core,
					item.orgId,
					item.projectId,
				)
			: undefined,
		listRecentWorkItemComments(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			limit: 10,
		}),
		listWorkItemAttempts(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			limit: 1,
		}),
		listWorkItemEvidence(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			limit: 10,
		}),
		listTediDisplayNamesByIds(host.deps.core, {
			organizationId: item.orgId,
			ids: [
				...(item.accountableOwnerType === "tedi" && item.accountableOwnerId
					? [item.accountableOwnerId]
					: []),
				...(item.stewardType === "tedi" && item.stewardId
					? [item.stewardId]
					: []),
			],
		}),
	]);
	const run = attempts.data[0];
	const lane = item.metadata?.laneDispatch;
	const hold =
		item.dispatchState === "held" &&
		lane &&
		typeof lane === "object" &&
		!Array.isArray(lane)
			? lane
			: null;
	return {
		...workSummary(item),
		description: item.description
			? wrapUntrustedInput(item.description.slice(0, 4000), "work_item")
			: null,
		project: project?.name ?? null,
		executor:
			item.executorId ??
			(typeof item.metadata?.executor === "string"
				? item.metadata.executor
				: null),
		dispatchState: item.dispatchState,
		holdReason:
			typeof hold?.reason === "string"
				? wrapUntrustedInput(hold.reason.slice(0, 300), "dispatch_reason")
				: null,
		holdNote:
			typeof hold?.note === "string"
				? wrapUntrustedInput(hold.note.slice(0, 2000), "dispatch_note")
				: null,
		tediNames: Object.fromEntries(
			tedis.map((tedi) => [tedi.id, tedi.displayName || tedi.name]),
		),
		steward: item.stewardId ? `${item.stewardType}:${item.stewardId}` : null,
		evidence: evidence.data.map(
			({ id, attemptId, claimKey, kind, uri, label, disposition }) => ({
				id,
				attemptId,
				claimKey,
				kind,
				uri,
				label,
				disposition,
			}),
		),
		moreEvidence: evidence.nextCursor !== null,
		accountableOwner: item.accountableOwnerId
			? `${item.accountableOwnerType}:${item.accountableOwnerId}`
			: null,
		latestRun: run
			? {
					id: run.id,
					state: run.runtimeState,
					outcome: run.outcome,
					executor: `${run.executorType}:${run.executorId}`,
					session: run.externalSessionKey,
					expiresAt: run.expiresAt,
					hasLiveLease:
						LIVE_WORK_ATTEMPT_RUNTIME_STATES.some(
							(state) => state === run.runtimeState,
						) &&
						!!run.expiresAt &&
						Date.parse(run.expiresAt) > Date.now(),
					report: run.summary
						? wrapUntrustedInput(run.summary.slice(0, 4000), "attempt_report")
						: null,
				}
			: null,
		comments: comments.map((comment) => ({
			author: `${comment.authorType}:${comment.authorId}`,
			createdAt: comment.createdAt,
			body: wrapUntrustedInput(comment.body.slice(0, 2000), "work_comment"),
		})),
		url: "/work/items/" + item.id,
	};
}

export async function commentOnWork(
	host: WorkHost,
	input: { workItemId: string; body: string },
) {
	const { actor } = await runActor(host);
	const body = z.string().trim().min(1).max(10_000).parse(input.body);
	const item = await reachableWork(host, input.workItemId);
	const comment = await addWorkItemComment(host.deps.core, {
		id: crypto.randomUUID(),
		workItemId: item.id,
		orgId: item.orgId,
		authorType: actor.type,
		authorId: actor.id,
		recordActivity: true,
		body,
		metadata: {
			source: "os.workspace.chat",
			workspaceId: host.deps.workspaceId,
		},
		createdAt: new Date().toISOString(),
	});
	return { id: comment.id, workItemId: item.id };
}

export async function acceptWork(
	host: WorkHost,
	input: { workItemId: string; doneWhen: string },
) {
	const { actor } = await runActor(host);
	const doneWhen = z.string().trim().min(1).max(2_000).parse(input.doneWhen);
	const item = await reachableWork(host, input.workItemId);
	if (item.disposition !== "proposed")
		throw new Error(`This Work Item is ${item.disposition}, not proposed`);
	const project = item.projectId
		? await getProjectByIdForOrganization(
				host.deps.core,
				item.orgId,
				item.projectId,
			)
		: null;
	if (!project)
		throw new Error(
			"This Work Item has no project; it can be accepted once it has one",
		);
	if (!(await operatesIn(host, actor.id, "acceptance"))(project))
		throw new Error(OPERATOR_REFUSAL);
	return workSummary(
		await acceptWorkItem(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			acceptanceContract: { version: 1, doneLooksLike: doneWhen },
			actor,
		}),
	);
}

export async function runnerHealth(
	host: WorkHost,
	projectId?: string,
): Promise<RunnerHealthReport> {
	const projectIds = await workProjectIds(host);
	if (projectIds && (!projectId || !projectIds.includes(projectId)))
		throw new Error("Specify a project linked to this workspace");

	const orgId = host.deps.organizationId;
	const now = new Date();
	const observedAt = now.toISOString();
	const [page, reports, settings] = await Promise.all([
		listWorkItemReadinessProjection(host.deps.core, {
			orgId,
			projectId,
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
					? wrapUntrustedInput(lane.topReason, "dispatch_reason")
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
				wrapUntrustedInput(detail, "dispatch_reason"),
			),
			attemptNumber: attempts.get(workItem.id)?.attemptNumber ?? 0,
		})),
	};
}

export async function factoryHealth(
	host: WorkHost,
	input: {
		factory?: string;
		runs?: number;
	},
): Promise<FactoryHealthReport> {
	const projectIds = await workProjectIds(host);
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
						? wrapUntrustedInput(epoch.error.slice(0, 500), "factory_run_error")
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
						entry.scheduleError.slice(0, 300),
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

export async function createWork(
	host: WorkHost,
	input: CreateWorkInput & { actorId: string },
	tracking?: { id: string; doneWhen: string },
): Promise<WorkItemSummary> {
	const title = input.title?.trim();
	if (!title) throw new Error("A Work Item needs a title");
	const workKind = input.workKind ?? "other";
	if (!(WORK_ITEM_KIND_VALUES as readonly string[]).includes(workKind))
		throw new Error(`Unknown Work kind ${workKind}`);
	const priority = input.priority ?? "normal";
	if (!(WORK_ITEM_PRIORITY_VALUES as readonly string[]).includes(priority))
		throw new Error(`Unknown Work priority ${priority}`);
	const actor = tracking ? (await runActor(host)).actor : null;
	const project = await workProject(host, input.projectId);
	if (actor && !(await operatesIn(host, actor.id, "acceptance"))(project))
		throw new Error(OPERATOR_REFUSAL);
	const now = new Date();
	const actorType =
		host.deps.actorKind === "service" ? "system" : host.deps.actorKind;
	let item = await createWorkItem(host.deps.core, {
		id: tracking?.id ?? crypto.randomUUID(),
		orgId: host.deps.organizationId,
		createdBy: { type: actorType, id: input.actorId },
		title,
		...(input.description?.trim()
			? { description: input.description.trim() }
			: {}),
		workKind: workKind as WorkItemKind,
		priority: priority as WorkItemPriority,
		projectId: project.id,
		...(actor
			? { accountableOwnerType: actor.type, accountableOwnerId: actor.id }
			: {}),
		...(host.deps.actorKind === "user"
			? { stewardType: "user" as const, stewardId: input.actorId }
			: {}),
		...workItemPurposeFor({
			objectiveId: project.objectiveId,
			workClass: "maintenance",
			now,
		}),
		sourceSessionKey:
			tracking && host.deps.conversationId
				? `workspace:${host.deps.workspaceId}:${host.deps.conversationId}`
				: host.deps.workspaceId,
		provenance: {
			source: "os.workspace.chat",
			workspaceId: host.deps.workspaceId,
		},
		createdAt: now.toISOString(),
	}).catch(async (error: unknown) => {
		if (!tracking || !actor) throw error;
		const existing = await getWorkItemById(
			host.deps.core,
			tracking.id,
			host.deps.organizationId,
		);
		if (
			!existing ||
			existing.stewardId !== actor.id ||
			existing.title !== title
		)
			throw error;
		return existing;
	});
	if (tracking && actor && item.disposition === "proposed")
		item = await acceptWorkItem(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			acceptanceContract: { version: 1, doneLooksLike: tracking.doneWhen },
			actor,
		});
	return workSummary(item);
}

export async function trackWork(
	host: WorkHost,
	id: string,
	draft: TrackWorkDraft,
	actorId: string,
) {
	try {
		return await createWork(
			host,
			{
				title: draft.title,
				description: draft.brief,
				projectId: draft.projectId,
				actorId,
			},
			{ id, doneWhen: draft.doneWhen },
		);
	} catch (error) {
		// The offer card has a project picker; the tedi-facing candidate
		// list is not for the person.
		if (error instanceof Error && error.message.startsWith(WHICH_PROJECT))
			throw new Error("Choose a project for this Work Item.");
		throw error;
	}
}

export async function workProject(
	host: Pick<WorkHost, "scope" | "workspace"> & {
		deps: Pick<TenantDataPortDeps, "core" | "organizationId">;
	},
	requestedProjectId?: string,
) {
	let projectId = requestedProjectId;
	if (projectId !== undefined) {
		const link = await getOsWorkspaceProject(host.deps.core, {
			...host.scope,
			projectId,
		});
		if (link?.status !== "active")
			throw new Error("That project is not linked to this workspace");
	} else {
		const { projectIds } = await host.workspace();
		if (projectIds.length === 0)
			throw new Error(
				"This workspace is not linked to a project, so it cannot file Work",
			);
		if (projectIds.length > 1) {
			const projects = await listActiveProjectsForOrganization(
				host.deps.core,
				host.deps.organizationId,
			);
			throw new Error(
				whichProject(
					projects.filter((project) => projectIds.includes(project.id)),
				),
			);
		}
		projectId = projectIds[0]!;
	}
	const project = await getProjectByIdForOrganization(
		host.deps.core,
		host.deps.organizationId,
		projectId,
	);
	if (!project) throw new Error("Project not found");
	return project;
}

/**
 * Whether this person may take a Work action in the organization's
 * projects: the rule the API applies to a person who accepts a task, or
 * who completes one or steers its run. An owner or admin may in every
 * project; a member only where the project names them as an operator for
 * that action.
 */
export async function operatesIn(
	host: { deps: Pick<TenantDataPortDeps, "core" | "organizationId"> },
	userId: string,
	action: "acceptance" | "completion",
) {
	const member = await getMemberAccessByUserId(
		host.deps.core,
		host.deps.organizationId,
		userId,
	);
	return (project: Project) => canOperateProjectWork(member, project, action);
}
