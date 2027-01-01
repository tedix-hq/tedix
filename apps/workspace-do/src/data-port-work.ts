import { Buffer } from "node:buffer";
import { TaskRepeatSchema } from "@tedix/api-contract/utils/task-repeat";
import { CallNotApplied, parseInput, WHICH_PROJECT } from "./call-failure";
import { z } from "zod";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	buildInsightCards,
	ListWorkActivityInputSchema,
	WORK_INSIGHT_COUNTS_SCOPE,
	WORK_INSIGHT_METRICS,
} from "@tedix/api-contract/schemas/work-activity";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import { searchWorkItemContent } from "@tedix/db/queries/work-items/work-item-search";
import { SearchWorkItemContentInputSchema } from "@tedix/api-contract/schemas/work-item-list-input";
import {
	publicWorkText,
	withoutWorkFigures,
} from "@tedix/api-contract/utils/work-billing-notes";
import {
	LIVE_WORK_ATTEMPT_RUNTIME_STATES,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { resolveWorkspaceWorkTedi } from "@tedix/db/queries/os-workspace-access/tedi";
import {
	commentTaskFiles,
	TASK_FILE_PROVIDER,
	taskFileMediaUrl,
	TaskFileReferenceSchema,
} from "@tedix/api-contract/schemas/task-files";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import {
	decodeTextFile,
	workspaceFileTextFormat,
} from "@tedix/api-contract/utils/workspace-file-text";
import {
	findSource,
	listTaskFiles,
} from "@tedix/db/queries/work-item-sources/reads";
import { workspaceUploadManifest } from "./attachments";
import { listWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import {
	addWorkItemComment,
	listRecentWorkItemComments,
} from "@tedix/db/queries/work-items/comments";
import {
	getProjectByIdForOrganization,
	listActiveProjectsForOrganization,
} from "@tedix/db/queries/projects/crud";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import {
	checkChatTaskHandIn,
	handInChatTask,
} from "@tedix/db/queries/work-items/human-hand-in";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import {
	listOpenWorkItemsAcrossProjects,
	listWorkItemsPage,
} from "@tedix/db/queries/work-items/work-item-lists";
import type { TrackWorkDraft } from "@tedix/api-contract/schemas/workspace-work-chat";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import {
	WORK_ITEM_DISPOSITION_VALUES,
	WORK_ITEM_KIND_VALUES,
	WORK_ITEM_PRIORITY_VALUES,
	type WorkItemDisposition,
	type WorkItemKind,
	type WorkItemPriority,
} from "@tedix/db/schema/work-item-enums";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type {
	CreateWorkInput,
	OpenWorkList,
	WorkItemDetail,
	WorkItemSummary,
	WorkListOptions,
	WorkspaceSnapshot,
} from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";
import { runActor } from "./data-port-actor";
import { factoryHealth } from "./data-port-work-health";
import type { WorkspaceWorkAction } from "@tedix/api-contract/schemas/workspace-work-action";
import {
	ledProjects,
	operatesIn,
	OPERATOR_REFUSAL,
	newWorkProject,
	requireActiveWorkMember,
	workReadScope,
} from "./data-port-work-projects";

interface WorkHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "actorKind"
		| "agentTurnId"
		| "answeringTediId"
		| "conversationId"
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

export async function listWork(host: WorkHost, options: WorkListOptions = {}) {
	const { projectIds, excludeProjectId, workspaceTaskId } =
		await workReadScope(host);
	if (
		options.projectId &&
		(options.projectId === excludeProjectId ||
			(projectIds && !projectIds.includes(options.projectId)))
	)
		throw new CallNotApplied("That project is not linked to this workspace");
	const disposition = options.disposition;
	if (
		disposition &&
		!(WORK_ITEM_DISPOSITION_VALUES as readonly string[]).includes(disposition)
	)
		throw new CallNotApplied(
			`disposition is one of ${WORK_ITEM_DISPOSITION_VALUES.join(", ")}`,
		);
	const query = options.query?.trim().toLowerCase() || undefined;
	const limit = Math.min(Math.max(options.limit ?? 100, 1), 100);
	const page = await listWorkItemsPage(host.deps.core, {
		orgId: host.deps.organizationId,
		excludeProjectId,
		...(options.projectId
			? { projectId: options.projectId }
			: projectIds
				? { projectIds, orWorkspaceId: workspaceTaskId }
				: {}),
		...(disposition ? { disposition: disposition as WorkItemDisposition } : {}),
		...(query ? { titleContains: query } : {}),
		sortBy: "changed",
		limit,
	});
	return page.data.map(workSummary);
}

const workspaceInsightsInput = z.strictObject({
	project: z.string().trim().min(1).max(300),
	from: z.iso.datetime(),
	until: z.iso.datetime(),
	eventTypes: z
		.array(
			z
				.string()
				.refine(
					(type) => Object.hasOwn(WORK_INSIGHT_METRICS, type),
					"Use a Work Insights event type",
				),
		)
		.max(6)
		.optional(),
});

export async function searchWorkContent(host: WorkHost, input: unknown) {
	const options = parseInput(SearchWorkItemContentInputSchema, input);
	const { projectIds, excludeProjectId, workspaceTaskId } =
		await workReadScope(host);
	const hits = await searchWorkItemContent(host.deps.core, {
		...options,
		projectIds,
		excludeProjectId,
		orWorkspaceId: workspaceTaskId,
		orgId: host.deps.organizationId,
	});
	return hits.map((hit) => ({
		...hit,
		title: wrapUntrustedInput(hit.title, "work_item"),
		replacedBy: hit.replacedBy && {
			...hit.replacedBy,
			title: wrapUntrustedInput(hit.replacedBy.title, "work_item"),
		},
		snippet: wrapUntrustedInput(
			hit.snippet,
			hit.commentId ? "work_comment" : "work_item",
		),
		workItemUrl: `/work/items/${hit.workItemId}${hit.commentId ? `?tab=activity&comment=${encodeURIComponent(hit.commentId)}` : ""}`,
	}));
}

export async function workInsights(host: WorkHost, input: unknown) {
	const { project, from, until, eventTypes } = parseInput(
		workspaceInsightsInput,
		input,
	);
	const { insights } = parseInput(ListWorkActivityInputSchema, {
		insights: { from, until },
	});
	const { core, organizationId: orgId } = host.deps;
	const [{ projectIds, excludeProjectId }, projects] = await Promise.all([
		workReadScope(host),
		listActiveProjectsForOrganization(core, orgId),
	]);
	const name = project.toLowerCase();
	const matches = projects.filter(
		({ id, key, name: label }) =>
			id !== excludeProjectId &&
			(!projectIds || projectIds.includes(id)) &&
			(id === project ||
				key.toLowerCase() === name ||
				label.toLowerCase() === name),
	);
	if (matches.length !== 1)
		throw new CallNotApplied(
			matches.length
				? "More than one readable project matches. Use its project ID."
				: "No readable project matches that name or ID.",
		);
	const projectId = matches[0]!.id;
	const types = eventTypes?.length
		? eventTypes
		: Object.keys(WORK_INSIGHT_METRICS);
	const result = await listWorkActivity(core, {
		orgId,
		projectId,
		excludeProjectId,
		visibleProjectIds: projectIds ?? undefined,
		insights,
		eventTypes: types,
		limit: 5,
	});
	return {
		projectId,
		insightCards: buildInsightCards(result.insightTotals ?? [], types),
		insightCountsScope: WORK_INSIGHT_COUNTS_SCOPE,
		events: result.events.map((event) => ({
			eventType: event.eventType,
			createdAt: event.createdAt,
			workItemTitle: wrapUntrustedInput(event.workItemTitle, "work_item"),
			workItemUrl: "/work/items/" + event.workItemId,
			sourceRevision: event.sourceRevision,
		})),
	};
}

export async function listOpenWork(
	host: WorkHost,
	options: { projectId?: string; query?: string } = {},
): Promise<OpenWorkList> {
	const [
		{ projectIds, excludeProjectId, workspaceTaskId },
		{ projectIds: linked },
		active,
	] = await Promise.all([
		workReadScope(host),
		host.workspace(),
		listActiveProjectsForOrganization(host.deps.core, host.deps.organizationId),
	]);
	let covers: OpenWorkList["covers"];
	let scope: string[];
	let withWorkspaceTasks = false;
	const notSearched: string[] = [];
	if (options.projectId) {
		if (
			options.projectId === excludeProjectId ||
			(projectIds && !projectIds.includes(options.projectId))
		)
			throw new CallNotApplied("That project is not linked to this workspace");
		covers = "project";
		scope = [options.projectId];
	} else if (projectIds) {
		covers = "linked_projects";
		scope = projectIds;
		withWorkspaceTasks = true;
		notSearched.push("Projects that are not linked to this workspace");
	} else {
		const led = ledProjects(host, active);
		[covers, scope] = led.length
			? ["led_projects", led.map((project) => project.id)]
			: linked.length
				? ["linked_projects", linked]
				: ["active_projects", active.map((project) => project.id)];
	}
	scope = scope.filter((id) => id !== excludeProjectId);
	if (scope.length > 80) {
		notSearched.push(`${scope.length - 80} more linked projects`);
		scope = scope.slice(0, 80);
	}
	const { items, counts, workspaceOpen } =
		await listOpenWorkItemsAcrossProjects(host.deps.core, {
			orgId: host.deps.organizationId,
			projectIds: scope,
			orWorkspaceId: withWorkspaceTasks ? workspaceTaskId : undefined,
			excludeProjectId,
			titleContains: options.query?.trim().toLowerCase() || undefined,
			limit: covers === "project" ? 100 : 30,
		});
	const byId = new Map(active.map((project) => [project.id, project]));
	const open = new Map(counts.map((row) => [row.projectId, row.open]));
	return {
		covers,
		workspaceTasks: withWorkspaceTasks ? { open: workspaceOpen } : null,
		notSearched,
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
	const [item, { projectIds, excludeProjectId, workspaceTaskId }] =
		await Promise.all([
			getWorkItemById(host.deps.core, workItemId, host.deps.organizationId),
			workReadScope(host),
		]);
	if (
		!item ||
		item.projectId === excludeProjectId ||
		(projectIds &&
			!(item.projectId && projectIds.includes(item.projectId)) &&
			!(workspaceTaskId && item.workspaceId === workspaceTaskId))
	)
		return null;
	return item;
}

async function reachableWork(host: WorkHost, workItemId: string) {
	const item = await workForChat(host, workItemId);
	if (!item)
		throw new CallNotApplied(
			"No Work Item with this id is reachable from this chat",
		);
	return item;
}

export async function prepareChatTaskResult(
	host: WorkHost,
	workItemId: string,
	expectedVersion?: number,
) {
	const { actor } = await runActor(host);
	const item = await reachableWork(host, workItemId);
	if (expectedVersion !== undefined && item.version !== expectedVersion)
		throw new CallNotApplied(
			"The task changed since this result was prepared. Nothing was saved.",
		);
	await checkChatTaskHandIn(host.deps.core, item, actor.id).catch(
		(error: unknown) => {
			if (error instanceof Error && error.name === "WorkFactoryError")
				throw new CallNotApplied(error.message);
			throw error;
		},
	);
	return {
		version: item.version,
		handIn: (outputId: string) =>
			handInChatTask(host.deps.core, item, actor.id, outputId),
	};
}

export async function openWorkFile(
	host: WorkHost,
	input: unknown,
	imageRoom: number,
) {
	const { workItemId, fileId } = parseInput(TaskFileReferenceSchema, input);
	await runActor(host);
	const { id, orgId } = await reachableWork(host, workItemId);
	const { core, workspaceFiles } = host.deps;
	const [source, manifest] = await Promise.all([
		findSource(core, {
			orgId,
			workItemId: id,
			projectId: null,
			provider: TASK_FILE_PROVIDER,
			externalId: fileId,
		}),
		workspaceUploadManifest(
			workspaceFiles,
			{ organizationId: orgId, workspaceId: id },
			{ workspaceId: id, resourceId: fileId },
		),
	]);
	if (!source || source.state === "tombstoned" || !manifest?.taskFile)
		throw new CallNotApplied("File not found on this task");
	const mimeType = manifest.mimeValidated
		? manifest.mimeType
		: "application/octet-stream";
	const filename = wrapUntrustedInput(manifest.filename, "task_filename");
	const result = {
		fileId,
		filename,
		mimeType,
		size: manifest.size,
		url: taskFileMediaUrl(orgId, id, fileId),
	};
	const format = workspaceFileTextFormat(manifest.filename, mimeType);
	const image =
		["image/png", "image/jpeg", "image/webp"].includes(mimeType) &&
		manifest.size <= imageRoom;
	const text =
		(format === "text" || format === "csv") && manifest.size <= 65_536;
	if (!image && !text) return { result };
	const object = await workspaceFiles.get(workspaceFileKey(orgId, id, fileId));
	if (!object || object.size !== manifest.size)
		throw new CallNotApplied("File not found on this task");
	const bytes = new Uint8Array(await object.arrayBuffer());
	if (image)
		return {
			result,
			image: {
				resourceId: fileId,
				mimeType,
				size: bytes.length,
				data: Buffer.from(bytes.buffer).toString("base64"),
			},
		};
	const content = decodeTextFile(bytes);
	return {
		result:
			content === null
				? result
				: {
						...result,
						text: wrapUntrustedInput(content.slice(0, 10_000), "task_file"),
						textTruncated: content.length > 10_000,
					},
	};
}

export async function getWork(
	host: WorkHost,
	workItemId: string,
	fileOffset = 0,
): Promise<WorkItemDetail> {
	await runActor(host);
	const item = await reachableWork(host, workItemId);
	const offset = parseInput(z.number().int().nonnegative(), fileOffset);
	const [project, comments, attempts, evidence, tedis, files] =
		await Promise.all([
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
			listTaskFiles(
				host.deps.core,
				{ orgId: item.orgId, workItemId: item.id },
				offset,
			),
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
			? wrapUntrustedInput(
					publicWorkText(item.description).slice(0, 4000),
					"work_item",
				)
			: null,
		version: item.version,
		handedInAt: item.handedInAt,
		project: project?.name ?? null,
		executor:
			item.executorId ??
			(typeof item.metadata?.executor === "string"
				? item.metadata.executor
				: null),
		dispatchState: item.dispatchState,
		holdReason:
			typeof hold?.reason === "string"
				? wrapUntrustedInput(
						publicWorkText(hold.reason).slice(0, 300),
						"dispatch_reason",
					)
				: null,
		holdNote:
			typeof hold?.note === "string"
				? wrapUntrustedInput(
						publicWorkText(hold.note).slice(0, 2000),
						"dispatch_note",
					)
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
				label: withoutWorkFigures(label),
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
		taskFiles: files.taskFiles.map((file) => ({
			...file,
			filename: wrapUntrustedInput(file.filename, "task_filename"),
		})),
		taskFilesNextOffset: files.taskFilesNextOffset,
		comments: comments.map((comment) => ({
			id: comment.id,
			author:
				comment.authorType === "imported"
					? "imported"
					: `${comment.authorType}:${comment.authorId}`,
			createdAt: comment.createdAt,
			...(comment.authorType === "imported"
				? {
						sourceAuthor:
							typeof comment.metadata?.sourceAuthor === "string"
								? wrapUntrustedInput(
										comment.metadata.sourceAuthor,
										"comment_author",
									)
								: null,
						sourceDate:
							typeof comment.metadata?.sourceDate === "string"
								? wrapUntrustedInput(
										comment.metadata.sourceDate,
										"comment_date",
									)
								: null,
					}
				: {}),
			body: wrapUntrustedInput(comment.body.slice(0, 2000), "work_comment"),
			fileIds: commentTaskFiles(comment.metadata).map(({ fileId }) => fileId),
		})),
		url: "/work/items/" + item.id,
	};
}

/**
 * Refuses a change to Work, a project or a factory this chat cannot reach.
 * The API still decides whether the sender may make it.
 */
export async function checkWorkAction(
	host: WorkHost,
	action: WorkspaceWorkAction,
): Promise<void> {
	await runActor(host);
	const items = [
		"workItemId" in action ? action.workItemId : null,
		"toWorkItemId" in action ? action.toWorkItemId : null,
		"relatedWorkItemId" in action ? action.relatedWorkItemId : null,
		"parentWorkItemId" in action ? action.parentWorkItemId : null,
	].filter((id): id is string => id !== null);
	for (const id of items) await reachableWork(host, id);
	// These reach past the linked projects, so only the sender may see them.
	if (
		action.type === "request.snooze" ||
		action.type === "project.create" ||
		action.type === "factory.create" ||
		action.type.startsWith("calendar.")
	) {
		const { projectIds } = await workReadScope(host);
		if (projectIds)
			throw new CallNotApplied("Ask for this in your own private workspace.");
	}
	if ("projectId" in action) {
		const { projectIds, excludeProjectId } = await workReadScope(host);
		if (
			action.projectId === excludeProjectId ||
			(projectIds && !projectIds.includes(action.projectId))
		)
			throw new CallNotApplied("That project is not linked to this workspace");
	}
	if (
		action.type === "factory.pause" ||
		action.type === "factory.resume" ||
		action.type === "factory.archive"
	) {
		const { factories } = await factoryHealth(host, {
			factory: action.factory,
			runs: 1,
		});
		if (!factories.some((entry) => entry.slug === action.factory))
			throw new CallNotApplied(
				"No factory with that slug is reachable from this chat. env.work.factoryHealth() lists them.",
			);
	}
}

export async function commentOnWork(
	host: WorkHost,
	input: { workItemId: string; body: string },
) {
	const { actor } = await runActor(host);
	const body = parseInput(z.string().trim().min(1).max(10_000), input.body);
	const item = await reachableWork(host, input.workItemId);
	// The screen records the person's Tedix user id, not their sign-in subject.
	// Only a comment recorded that way can be edited or deleted by its author.
	const member = await getMemberAccessByUserId(
		host.deps.core,
		item.orgId,
		actor.id,
	);
	const comment = await addWorkItemComment(host.deps.core, {
		id: crypto.randomUUID(),
		workItemId: item.id,
		orgId: item.orgId,
		authorType: actor.type,
		authorId: member?.userId ?? actor.id,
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
	const doneWhen = parseInput(
		z.string().trim().min(1).max(2_000),
		input.doneWhen,
	);
	const item = await reachableWork(host, input.workItemId);
	if (item.disposition !== "proposed")
		throw new CallNotApplied(
			`This Work Item is ${item.disposition}, not proposed`,
		);
	const project = item.projectId
		? await getProjectByIdForOrganization(
				host.deps.core,
				item.orgId,
				item.projectId,
			)
		: null;
	if (!project)
		throw new CallNotApplied(
			"This Work Item has no project; it can be accepted once it has one",
		);
	if (!(await operatesIn(host, actor.id, "acceptance"))(project))
		throw new CallNotApplied(OPERATOR_REFUSAL);
	return workSummary(
		await acceptWorkItem(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			acceptanceContract: { version: 1, doneLooksLike: doneWhen },
			actor,
		}),
	);
}

/**
 * What filing this item would write, or why it cannot be filed. A staged
 * item runs this before the person is asked, so accepting it can work.
 */
export async function newWork(host: WorkHost, input: CreateWorkInput) {
	const title = input.title?.trim();
	if (!title) throw new CallNotApplied("A Work Item needs a title");
	const workKind = input.workKind ?? "other";
	if (!(WORK_ITEM_KIND_VALUES as readonly string[]).includes(workKind))
		throw new CallNotApplied(
			`Unknown Work kind ${workKind}. Use one of: ${WORK_ITEM_KIND_VALUES.join(", ")}`,
		);
	const priority = input.priority ?? "normal";
	if (!(WORK_ITEM_PRIORITY_VALUES as readonly string[]).includes(priority))
		throw new CallNotApplied(
			`Unknown Work priority ${priority}. Use one of: ${WORK_ITEM_PRIORITY_VALUES.join(", ")}`,
		);
	const dueDate = input.dueDate
		? parseInput(z.iso.date(), input.dueDate)
		: undefined;
	const repeats = input.repeats
		? parseInput(TaskRepeatSchema, input.repeats)
		: undefined;
	if (repeats && !input.forMe)
		throw new CallNotApplied(
			"Only a task a person does can repeat: add forMe if the sender does it. For an agent, use env.chat.scheduleTask.",
		);
	if (repeats && "cron" in repeats && !dueDate)
		throw new CallNotApplied(
			"A repeating task needs dueDate, the first day it is due",
		);
	let assignee: { id: string; label: string } | undefined;
	if (input.assigneeTedi !== undefined || input.assigneeTediId !== undefined) {
		if (
			input.forMe ||
			(input.assigneeTedi !== undefined && input.assigneeTediId !== undefined)
		)
			throw new CallNotApplied("Choose one assignee for the task.");
		const { actor } = await runActor(host);
		await requireActiveWorkMember(
			host.deps,
			actor.id,
			"Assigning a task requires an active organization membership.",
		);
		const requested = parseInput(
			z.string().trim().min(1).max(240),
			input.assigneeTediId ?? input.assigneeTedi,
		);
		const answering =
			input.assigneeTediId === undefined && requested.toLowerCase() === "you";
		const id = answering ? host.deps.answeringTediId : input.assigneeTediId;
		if (!answering || id)
			assignee = await resolveWorkspaceWorkTedi(host.deps.core, {
				organizationId: host.deps.organizationId,
				userId: actor.id,
				...(id ? { id: id.trim() } : { name: requested }),
			});
		if (!assignee)
			throw new CallNotApplied(
				"I couldn’t verify the requested tedi as an available assignee. No task was filed. Ask the person to confirm the tedi or whether to leave the task unassigned.",
			);
	}
	return {
		title,
		dueDate,
		repeats,
		workKind: workKind as WorkItemKind,
		priority: priority as WorkItemPriority,
		project: await newWorkProject(host, input),
		assignee,
	};
}

export async function createWork(
	host: WorkHost,
	input: CreateWorkInput & { actorId: string },
	tracking?: { id: string; doneWhen: string },
): Promise<WorkItemSummary> {
	const actor = tracking || input.forMe ? (await runActor(host)).actor : null;
	const { title, workKind, priority, project, dueDate, repeats, assignee } =
		await newWork(host, input);
	const operates =
		actor && (await operatesIn(host, actor.id, "acceptance"))(project);
	if (tracking && !operates) throw new CallNotApplied(OPERATOR_REFUSAL);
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
		workKind,
		priority,
		projectId: project.id,
		...(actor
			? { accountableOwnerType: actor.type, accountableOwnerId: actor.id }
			: {}),
		...(input.forMe
			? { executorType: "human" as const, executorId: "human" }
			: assignee
				? { executorType: "tedi" as const, executorId: assignee.id }
				: {}),
		dueDate,
		...(repeats && actor
			? { metadata: { repeats, repeatsSetBy: actor.id } }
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
	// The person's own task is theirs to start; a member's waits for a decision.
	const doneWhen = tracking?.doneWhen ?? (operates ? title : undefined);
	if (doneWhen && actor && item.disposition === "proposed")
		item = await acceptWorkItem(host.deps.core, {
			orgId: item.orgId,
			workItemId: item.id,
			acceptanceContract: { version: 1, doneLooksLike: doneWhen },
			actor,
		});
	return {
		...workSummary(item),
		project: project.name,
		assignee: input.forMe ? "You" : (assignee?.label ?? null),
	};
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
			throw new CallNotApplied("Choose a project for this Work Item.");
		throw error;
	}
}
