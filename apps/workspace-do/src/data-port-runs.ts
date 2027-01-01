import { CallNotApplied, parseInput } from "./call-failure";
import { StartWorkspaceRunSchema } from "@tedix/api-contract/schemas/workspace-work-chat";
import {
	ListWorkAttemptStepsInputSchema,
	SendWorkAttemptMessageInputSchema,
	StopWorkAttemptInputSchema,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import { describeWorkAttemptRun } from "@tedix/api-contract/utils/work-attempt-run";
import { withoutWorkFigures } from "@tedix/api-contract/utils/work-billing-notes";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import {
	listLiveWorkRuns,
	listWorkAttemptSteps,
} from "@tedix/db/queries/work-items/attempt-step-reads";
import {
	queueWorkItemFollowUp,
	sendWorkAttemptMessage,
} from "@tedix/db/queries/work-items/attempt-messages";
import {
	getProjectByIdForOrganization,
	listActiveProjectsForOrganization,
} from "@tedix/db/queries/projects/crud";
import { WORKSPACE_RUN_SOURCE } from "@tedix/db/queries/work-items/agent-run-sources";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
} from "@tedix/db/queries/work-items/work-item-reads";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import type {
	LiveRunSummary,
	WorkspaceSnapshot,
	StartRunInput,
} from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";
import { runActor } from "./data-port-actor";
import {
	workReadScope,
	requireActiveWorkMember,
	operatesIn,
	workProject,
	ledProjects,
	OPERATOR_REFUSAL,
	whichProject,
} from "./data-port-work-projects";

interface RunHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "agentTurnId"
		| "answeringTediId"
		| "approvalMode"
		| "conversationId"
		| "core"
		| "excludedWorkProject"
		| "organizationId"
		| "personScope"
		| "workspaceId"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
	workspace: () => Promise<WorkspaceSnapshot>;
}

export async function listRuns(host: RunHost): Promise<{
	runs: LiveRunSummary[];
	complete: boolean;
	limit: number;
}> {
	const { actor, sourceSessionKey } = await runActor(host);
	const { projectIds, excludeProjectId } = await workReadScope(host);
	const [page, projects, operates] = await Promise.all([
		listLiveWorkRuns(host.deps.core, {
			orgId: host.deps.organizationId,
			projectIds,
			excludeProjectId,
		}),
		listActiveProjectsForOrganization(host.deps.core, host.deps.organizationId),
		operatesIn(host, actor.id, "completion"),
	]);
	const byId = new Map(projects.map((project) => [project.id, project]));
	const now = Date.now();
	const runs = page.runs.map((row) => {
		const project = row.projectId ? byId.get(row.projectId) : undefined;
		const startedInThisChat = row.sourceSessionKey === sourceSessionKey;
		return {
			workItemId: row.workItemId,
			title: row.title,
			projectId: row.projectId,
			project: project?.name ?? null,
			executor: row.attemptExecutorId,
			requestedExecutor: row.itemExecutorId,
			actualExecutor: {
				type: row.attemptExecutorType,
				id: row.attemptExecutorId,
			},
			attemptId: row.attemptId,
			executorSessionId: row.executorSessionId,
			externalSessionKey: row.externalSessionKey,
			verifiedHarness:
				row.verifiedSessionId && row.harness && row.harnessVersion
					? { name: row.harness, version: row.harnessVersion }
					: null,
			expiresAt: row.expiresAt,
			state: row.runtimeState,
			startedAt: row.startedAt,
			minutesRunning: Math.max(
				0,
				Math.round((now - Date.parse(row.startedAt)) / 60_000),
			),
			lastHeartbeatAt: row.heartbeatAt,
			lastStep: row.lastStep
				? {
						at: new Date(row.lastStep.at).toISOString(),
						kind: row.lastStep.kind,
						text: wrapUntrustedInput(
							withoutWorkFigures(row.lastStep.text).slice(0, 300),
							"agent_run",
						),
					}
				: null,
			startedInThisChat,
			canSteer:
				(startedInThisChat &&
					row.accountableOwnerType === actor.type &&
					row.accountableOwnerId === actor.id) ||
				(!!project && operates(project)),
			url: "/work/items/" + row.workItemId,
		};
	});
	return { complete: page.complete, limit: page.limit, runs };
}

/**
 * The project a run goes to. A shared workspace reaches only its linked
 * projects. In a workspace only the sender can open, the person's own
 * permission decides. With no project named it is never guessed: it is
 * the one project linked or led by the answering tedi, else refused with
 * the candidates.
 */
async function runProject(
	host: RunHost,
	userId: string,
	requestedProjectId?: string,
) {
	if (!host.deps.personScope) return workProject(host, requestedProjectId);
	const [{ projectIds }, projects] = await Promise.all([
		host.workspace(),
		listActiveProjectsForOrganization(host.deps.core, host.deps.organizationId),
	]);
	const possible = new Set([
		...projectIds,
		...ledProjects(host, projects).map((project) => project.id),
	]);
	const projectId =
		requestedProjectId ?? (possible.size === 1 ? [...possible][0] : undefined);
	if (!projectId) {
		const accepts = await operatesIn(host, userId, "acceptance");
		throw new CallNotApplied(
			whichProject(
				projects.filter((project) =>
					possible.size ? possible.has(project.id) : accepts(project),
				),
			),
		);
	}
	// A linked project takes the same build access as in a shared workspace.
	if (projectIds.includes(projectId)) return workProject(host, projectId);
	const project = projects.find((candidate) => candidate.id === projectId);
	if (!project) throw new CallNotApplied("Project not found");
	if (!(await operatesIn(host, userId, "acceptance"))(project))
		throw new CallNotApplied(OPERATOR_REFUSAL);
	return project;
}

export async function listRunProjects(host: RunHost) {
	const { actor } = await runActor(host);
	const { projectIds } = await host.workspace();
	const accepts = host.deps.personScope
		? await operatesIn(host, actor.id, "acceptance")
		: () => false;
	return (
		await listActiveProjectsForOrganization(
			host.deps.core,
			host.deps.organizationId,
		)
	)
		.filter((project) => projectIds.includes(project.id) || accepts(project))
		.map(({ id, key, name, objectiveId }) => ({ id, key, name, objectiveId }));
}

/** The longest goal text one area returns. */
const GOAL_CHARS = 300;

/**
 * What each area is for, read where Work is read: every project in a chat
 * only the sender can open, otherwise the linked ones. Areas the answering
 * tedi leads come first. A description may open with other notes, so the
 * part after "Goal:" counts when there is one.
 */
export async function listGoals(host: RunHost) {
	const { projectIds, excludeProjectId } = await workReadScope(host);
	const projects = (
		await listActiveProjectsForOrganization(
			host.deps.core,
			host.deps.organizationId,
		)
	).filter(
		(project) =>
			project.id !== excludeProjectId &&
			(!projectIds || projectIds.includes(project.id)),
	);
	const led = new Set(ledProjects(host, projects));
	return projects
		.flatMap((project) => {
			const goal = project.description?.replace(/^.*?\bGoal:\s*/s, "").trim();
			return goal
				? [
						{
							projectId: project.id,
							area: project.name,
							goal: wrapUntrustedInput(goal.slice(0, GOAL_CHARS), "area_goal"),
							...(led.has(project) ? { ledByYou: true as const } : {}),
						},
					]
				: [];
		})
		.sort((a, b) => Number("ledByYou" in b) - Number("ledByYou" in a));
}

export async function startRun(
	host: RunHost,
	input: StartRunInput,
	explicit = false,
) {
	const { actor, sourceSessionKey, agentTurnId } = await runActor(host);
	await requireActiveWorkMember(
		host.deps,
		actor.id,
		"Starting a run requires an active organization membership",
	);
	const {
		title,
		brief,
		doneWhen,
		executor,
		shipAndVerify,
		changesCode,
		requiresRepository,
		projectId,
	} = parseInput(StartWorkspaceRunSchema, input);
	const project = await runProject(host, actor.id, projectId);
	if (explicit && !(await operatesIn(host, actor.id, "acceptance"))(project))
		throw new CallNotApplied(OPERATOR_REFUSAL);
	// A runner fails a coding run that ends without a landed commit; a
	// research task is done when the agent says so.
	const workKind = changesCode === false ? "research" : "coding";
	const { core, organizationId: orgId, workspaceId } = host.deps;
	if (shipAndVerify && workKind !== "coding")
		throw new CallNotApplied("Ship and verify requires a coding task");
	if (shipAndVerify && !(await getRunnerChecks(core, orgId)).waitForDeploy)
		throw new CallNotApplied(
			"The organization has disabled automatic deployment waits",
		);
	const now = new Date();
	const intent = {
		orgId,
		sourceIntentId: sourceSessionKey + ":" + agentTurnId,
	};
	const item = await createWorkItem(core, {
		id: crypto.randomUUID(),
		orgId,
		createdBy: actor,
		accountableOwnerType: actor.type,
		accountableOwnerId: actor.id,
		stewardType: actor.type,
		stewardId: actor.id,
		title,
		description: brief,
		workKind,
		...(shipAndVerify ? { reviewPolicy: "check" as const } : {}),
		projectId: project.id,
		...(project.objectiveId
			? { objectiveId: project.objectiveId, workClass: "objective" as const }
			: workItemPurposeFor({ workClass: "maintenance", now })),
		executorType: "external_agent",
		executorId: executor,
		sourceSessionKey,
		sourceIntentId: intent.sourceIntentId,
		provenance: { source: "os.workspace.chat", workspaceId },
		// The ready list puts a task with this marker first.
		metadata: {
			source: WORKSPACE_RUN_SOURCE,
			...(shipAndVerify ? { shipAndVerify, requestedExecutor: executor } : {}),
			requiresRepository: changesCode !== false || requiresRepository === true,
			// The chat's mode, for the run's own approvals.
			...(host.deps.approvalMode
				? { approvalMode: host.deps.approvalMode }
				: {}),
		},
		createdAt: now.toISOString(),
	}).catch(async (error: unknown) => {
		const existing = await getWorkItemBySourceIntentId(core, intent);
		if (!existing) throw error;
		if (
			existing.sourceSessionKey !== sourceSessionKey ||
			existing.accountableOwnerId !== actor.id ||
			existing.title !== title ||
			existing.description !== brief ||
			existing.workKind !== workKind ||
			existing.metadata?.shipAndVerify !== shipAndVerify ||
			(existing.metadata?.requiresRepository ?? true) !==
				(changesCode !== false || requiresRepository === true) ||
			(shipAndVerify
				? existing.metadata?.requestedExecutor
				: existing.executorId) !== executor ||
			existing.projectId !== project.id ||
			(existing.acceptanceContract &&
				existing.acceptanceContract.doneLooksLike !== doneWhen)
		)
			throw new CallNotApplied(
				"A different coding task was already filed by this message",
			);
		return existing;
	});
	try {
		if (item.disposition === "proposed") {
			await acceptWorkItem(core, {
				orgId,
				workItemId: item.id,
				acceptanceContract: { version: 1, doneLooksLike: doneWhen },
				actor,
			});
		}
	} catch (error) {
		const current = await getWorkItemById(core, item.id, orgId);
		if (current?.acceptanceContract?.doneLooksLike !== doneWhen)
			throw new Error(
				"Task /work/items/" +
					item.id +
					" was filed but could not be accepted: " +
					(error instanceof Error ? error.message : String(error)),
			);
	}
	return {
		kind: "agent_run" as const,
		workItemId: item.id,
		title,
		executor,
		url: "/work/items/" + item.id,
		requestedAt: item.createdAt,
		projectId: project.id,
	};
}

/**
 * A run this chat may read: one started in this conversation, or in a
 * workspace only the sender can open, any run in the organization.
 */
async function visibleRun(host: RunHost, workItemId: string) {
	const { actor, sourceSessionKey } = await runActor(host);
	const [item, { projectIds, excludeProjectId }] = await Promise.all([
		getWorkItemById(host.deps.core, workItemId, host.deps.organizationId),
		workReadScope(host),
	]);
	const startedHere = item?.sourceSessionKey === sourceSessionKey;
	if (
		!item ||
		item.projectId === excludeProjectId ||
		item.executorType !== "external_agent" ||
		(!startedHere && projectIds !== null)
	)
		throw new CallNotApplied("This run was not started in this conversation");
	return { item, actor, startedHere };
}

const RUN_TEXT_MAX_CHARS = 2_000;

function wrapRunText(text: string) {
	// Drop a trailing high surrogate if the limit splits a character.
	const preview = withoutWorkFigures(text)
		.slice(0, RUN_TEXT_MAX_CHARS)
		.replace(/[\uD800-\uDBFF]$/u, "");
	return wrapUntrustedInput(preview, "agent_run");
}

export async function readRun(
	host: RunHost,
	input: { workItemId: string; afterSeq?: number },
) {
	const { id: workItemId, afterSeq } = ListWorkAttemptStepsInputSchema.parse({
		id: input.workItemId,
		afterSeq: input.afterSeq,
	});
	const { item } = await visibleRun(host, workItemId);
	const params = { orgId: item.orgId, workItemId, afterSeq, limit: 500 };
	let page = await listWorkAttemptSteps(host.deps.core, params);
	let steps = page.steps.slice(-40);
	// Keep the newest 40 even when the run's log spans several pages.
	for (
		let pages = 1;
		pages < 4 && page.attemptId && page.steps.length === params.limit;
		pages++
	) {
		page = await listWorkAttemptSteps(host.deps.core, {
			...params,
			attemptId: page.attemptId,
			afterSeq: page.steps.at(-1)!.seq,
		});
		steps = [...steps, ...page.steps].slice(-40);
	}
	return {
		kind: "agent_run_steps" as const,
		workItemId,
		live: page.live,
		steps: steps.map(({ seq, at, kind, text }) => ({
			seq,
			at,
			kind,
			text: wrapRunText(text),
		})),
		messages: page.messages.map(
			({
				id,
				kind,
				body,
				senderType,
				senderId,
				interrupt,
				createdAt,
				deliveredAt,
				appliedAt,
			}) => ({
				id,
				kind,
				body: wrapRunText(body),
				senderType,
				senderId,
				interrupt,
				createdAt,
				deliveredAt,
				appliedAt,
			}),
		),
	};
}

async function steerRun(
	host: RunHost,
	workItemId: string,
	kind: "follow_up" | "stop",
	body: string,
	interrupt = false,
) {
	const { item, actor, startedHere } = await visibleRun(host, workItemId);
	// The owner of a task started here steers it; any other run follows
	// the API's rule for steering: an owner or admin, or a project operator.
	const owns =
		startedHere &&
		item.accountableOwnerType === actor.type &&
		item.accountableOwnerId === actor.id;
	const project =
		!owns && item.projectId
			? await getProjectByIdForOrganization(
					host.deps.core,
					item.orgId,
					item.projectId,
				)
			: null;
	if (
		!owns &&
		!(project && (await operatesIn(host, actor.id, "completion"))(project))
	)
		throw new CallNotApplied(
			startedHere
				? "The person who owns this task can steer its run"
				: "Steering this run needs an organization owner or admin, or a member the project names as an operator",
		);
	if (
		kind === "stop" &&
		owns &&
		item.metadata?.source === WORKSPACE_RUN_SOURCE &&
		item.metadata.shipAndVerify &&
		item.disposition === "accepted"
	) {
		const target = item.reviewWorkItemId
			? await getWorkItemById(host.deps.core, item.reviewWorkItemId, item.orgId)
			: item;
		if (
			!target ||
			(target !== item &&
				(target.reviewOfWorkItemId !== item.id ||
					target.parentWorkItemId !== item.id ||
					target.metadata?.liveReviewSurface !== item.metadata.shipAndVerify ||
					target.projectId !== item.projectId ||
					target.accountableOwnerId !== item.accountableOwnerId ||
					target.accountableOwnerType !== item.accountableOwnerType))
		)
			throw new CallNotApplied(
				"The review changed. Check the current Work before stopping it.",
			);
		const stop = async (work: typeof item) =>
			cancelWorkItem(host.deps.core, {
				orgId: item.orgId,
				workItemId: work.id,
				actor,
				expectedWorkItemVersion: work.version,
				reason: "Stopped from the originating conversation",
			});
		const sent = await sendWorkAttemptMessage(host.deps.core, {
			orgId: item.orgId,
			workItemId: target.id,
			kind,
			body,
			sender: actor,
		});
		if (!sent && target.disposition === "accepted") await stop(target);
		if (target !== item) await stop(item);
		return sent;
	}
	if (kind === "follow_up") {
		const run = await listWorkAttemptSteps(host.deps.core, {
			orgId: item.orgId,
			workItemId,
			limit: 1,
		});
		const capabilities =
			run.live &&
			run.attempt &&
			describeWorkAttemptRun(run.attempt, run.steps).capabilities;
		if (capabilities && !capabilities.followUp)
			throw new CallNotApplied(
				capabilities.followUpNote ?? "This run does not accept follow-ups",
			);
	}
	const message = await sendWorkAttemptMessage(host.deps.core, {
		orgId: item.orgId,
		workItemId,
		kind,
		body,
		sender: actor,
		interrupt,
	});
	if (message) return message;
	// No run took it: say whether the run has not started or how it ended.
	const { attemptId, outcome } = await listWorkAttemptSteps(host.deps.core, {
		orgId: item.orgId,
		workItemId,
		limit: 1,
	});
	if (item.disposition === "completed")
		throw new CallNotApplied("This run has finished");
	if (item.disposition === "cancelled")
		throw new CallNotApplied("This run was cancelled");
	if (!attemptId) {
		const waiting =
			kind === "follow_up" && !interrupt
				? await queueWorkItemFollowUp(host.deps.core, {
						orgId: item.orgId,
						workItemId,
						body,
						sender: actor,
					})
				: null;
		if (waiting) return waiting;
		throw new CallNotApplied(
			kind === "stop"
				? "This run has not started yet, so there is nothing to stop"
				: interrupt
					? "This run has not started yet, so there is nothing to interrupt"
					: "This run is just starting. Send the follow-up again in a moment",
		);
	}
	throw new CallNotApplied(
		outcome === "succeeded"
			? "This run has finished"
			: outcome === "cancelled"
				? "This run was stopped"
				: outcome === "failed" || outcome === "rejected"
					? "This run failed"
					: outcome === "expired"
						? "This run was interrupted and is not running now"
						: kind === "stop"
							? "No run is in progress"
							: "This run is stopping or waiting to resume, so it cannot take a follow-up right now",
	);
}

export async function sendRunMessage(
	host: RunHost,
	input: {
		workItemId: string;
		message: string;
		interrupt?: boolean;
	},
) {
	const {
		id: workItemId,
		body,
		interrupt,
	} = parseInput(SendWorkAttemptMessageInputSchema, {
		id: input.workItemId,
		body: input.message,
		interrupt: input.interrupt,
	});
	const message = await steerRun(
		host,
		workItemId,
		"follow_up",
		body,
		interrupt,
	);
	if (!message) throw new CallNotApplied("The run did not take the follow-up");
	return {
		kind: "agent_run_message" as const,
		workItemId,
		messageId: message.id,
		delivery: message.attemptId
			? ("to_running_agent" as const)
			: ("when_run_starts" as const),
		note: message.interrupt
			? "Interrupt requested. The runner will try to stop its current step to apply the follow-up."
			: message.attemptId
				? "Saved for the run. The agent gets it after its current step."
				: "Saved. The run has not started yet; the agent gets this follow-up when it starts.",
	};
}

export async function stopRun(host: RunHost, input: { workItemId: string }) {
	const { id: workItemId } = parseInput(StopWorkAttemptInputSchema, {
		id: input.workItemId,
	});
	await steerRun(host, workItemId, "stop", "");
	return { kind: "agent_run_stop" as const, workItemId };
}
