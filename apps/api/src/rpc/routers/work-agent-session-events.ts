import { agentSessionEventBodies } from "../../services/agent-session-event-bodies";
import { SESSION_ACTIVITY_RESOURCE } from "@tedix/api-contract/schemas/agent-session-requests";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { scrubText } from "@tedix/context-core/trace-safety";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { authorizePersonalResourceDelegation } from "../../services/personal-resource-delegation-run";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import {
	getAgentSessionActivitySnapshot,
	listAgentSessionActivity,
	listAgentSessionActivityCoverage,
	getAgentSessionRequest,
	updateAgentSessionRequests,
} from "@tedix/db/queries/agent-session-turn-reads";
import { countUnprocessedAgentSessionEvents } from "@tedix/db/queries/agent-session-retry";
import { listWorkItemLinkedSessions } from "@tedix/db/queries/work-agent-sessions";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import type { AgentSessionActivityScope } from "@tedix/db/queries/agent-session-turn-reads";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { acceptAgentSessionEvents } from "../../services/agent-session-request-ledger";
import { boardOwnerIdentity } from "../human-panel-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	authenticatedOs,
	readOs,
	requireBoardOwner,
	writeOs,
} from "./work-agent-session-layout";
import { activityRange, requestOutput } from "./work-agent-session-lists";

async function readSessionEvents(
	context: BaseContext,
	owner: AgentSessionActivityScope,
	input: {
		since: string;
		until?: string;
		cursor?: { sourceAt: string; id: string; snapshotId: number };
		limit: number;
	},
) {
	const { since, until, dates } = activityRange(input);
	const snapshotId =
		input.cursor?.snapshotId ??
		(await getAgentSessionActivitySnapshot(context.db, owner));
	const cursor = input.cursor
		? {
				sourceAt: new Date(input.cursor.sourceAt).toISOString(),
				id: input.cursor.id,
				snapshotId,
			}
		: undefined;
	const page = await listAgentSessionActivity(context.db, {
		eventBodies: agentSessionEventBodies(context.env.TEDI_R2_BUCKET),
		...owner,
		since,
		until,
		snapshotId,
		cursor,
		limit: input.limit,
	});
	const counts = await listAgentSessionActivityCoverage(context.db, {
		...owner,
		since,
		until,
		snapshotId,
	});
	const byDate = new Map(counts.map((row) => [row.date, row]));
	return {
		data: page.data.map((row) => ({
			id: row.id,
			harness: row.harness,
			sessionKey: scrubText(row.sessionKey),
			repository: row.repository ? scrubText(row.repository) : null,
			kind: row.kind,
			sourceAt: row.sourceAt,
			text: scrubText(row.body).slice(0, 12000),
			activity: row.activity ? scrubText(row.activity).slice(0, 4000) : null,
		})),
		nextCursor: page.nextCursor,
		coverage: {
			from: since,
			through: until,
			days: counts,
			missingDates: dates.filter((date) => !byDate.has(date)),
		},
	};
}

/**
 * Store uploaded events and enqueue the owner's durable observer/reflector
 * drain. Queue continuations also process earlier pending events.
 */
export const recordEventsProcedure = writeOs.recordEvents.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const result = await acceptAgentSessionEvents(context.db, {
			eventBodies: agentSessionEventBodies(context.env.TEDI_R2_BUCKET),
			...owner,
			events: input.events,
			retryFailed: input.retryFailed,
			rebuildFailedSession: input.rebuildFailedSession,
			now: new Date().toISOString(),
		});
		if (
			result.rebuilt === 0 ||
			(input.retryFailed && !result.accepted && !result.retried)
		)
			return result;
		const { enqueueAgentSessionEvents } =
			await import("../../services/agent-session-event-queue");
		await enqueueAgentSessionEvents(context.env, owner);
		return result;
	},
);

/**
 * The sessions linked to the Work of the caller's own active admitted Attempt
 * (and, for a Check, the Work it checks). The caller-supplied ids are only a
 * lookup key: the Attempt must belong to the verified executor and session.
 */
async function requireAttemptSessionScope(
	context: BaseContext,
	input: { workItemId?: string; attemptId?: string },
): Promise<AgentSessionActivityScope> {
	if (!input.workItemId || !input.attemptId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Reading a runner's session events needs both workItemId and attemptId; only one was given",
		);
	const { attemptId } = input;
	const organizationId = requireOrgId(context);
	const agent = await verifiedExternalAgent(context, organizationId);
	if (!agent)
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Attempt ${attemptId} cannot read session events: the caller is not a verified external agent`,
		);
	try {
		const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
			orgId: organizationId,
			workItemId: input.workItemId,
			attemptId,
			executor: agent.executor,
			sessionId: agent.executor.sessionId,
			externalSessionKey: agent.externalSessionKey,
		});
		if (!attempt.admissionId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Attempt ${attemptId} cannot read session events: it has no admission`,
			);
	} catch (error) {
		if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Attempt ${attemptId} cannot read session events: it is not the caller's active Attempt on that Work Item`,
			);
		throw error;
	}
	return {
		organizationId,
		sessions: await listWorkItemLinkedSessions(context.db, {
			organizationId,
			workItemId: input.workItemId,
		}),
	};
}

export const listEventsProcedure = authenticatedOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"An authenticated human reads only their own events; a runner reads only sessions linked to the Work of its own verified, active admitted Attempt (or the Work its Check checks)",
			},
			"mcp:work.read",
		),
	)
	.listEvents.handler(async ({ input, context }) => {
		const { workItemId, attemptId, ...range } = input;
		if (!workItemId && !attemptId && !boardOwnerIdentity(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Pass workItemId and attemptId of your admitted Attempt to read the Work's linked session events; reading without them is for a signed-in human",
			);
		const scope =
			workItemId || attemptId
				? await requireAttemptSessionScope(context, { workItemId, attemptId })
				: requireBoardOwner(context);
		return readSessionEvents(context, scope, range);
	});

export const listActivityProcedure = authenticatedOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only a trusted worker skill run with its ledger owner's exact live read delegation can read session activity; human and other machine principals are denied",
			},
			"mcp:work.read",
		),
	)
	.listActivity.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const runId = context.headers.get("X-Tedix-Skill-Run-Id");
		// An organization gateway mounts the platform tool under its app prefix
		// (`tedix__list_agent_session_activity`); the method must still match.
		if (
			context.authType !== "service-binding" ||
			!context.tediId ||
			!runId ||
			context.headers.get("X-Tedix-Mcp-Tool-Id")?.split("__").at(-1) !==
				SESSION_ACTIVITY_RESOURCE.toolId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires a trusted skill run",
			);
		const run = await getSkillRun(
			context.db,
			runId,
			organizationId,
			context.env.ENVIRONMENT,
		);
		if (
			!run ||
			run.tediId !== context.tediId ||
			!run.skillId ||
			!run.skillRevision
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Session activity requires the calling worker's run",
			);
		const envelope = OsDerivedAccessEnvelopeSchema.safeParse(
			run.resourceAccessEnvelope,
		);
		const source = envelope.success
			? envelope.data.sources.find(
					(s) =>
						s.providerId === SESSION_ACTIVITY_RESOURCE.providerId &&
						s.toolIds?.includes(SESSION_ACTIVITY_RESOURCE.toolId),
				)
			: undefined;
		if (!source?.delegationId || !source.connectionInstanceId)
			return {
				status: "needs_grant" as const,
				summary: "waiting for the owner's grant",
				data: [],
			};
		const use = {
			delegationId: source.delegationId,
			tediId: context.tediId,
			skillId: run.skillId,
			skillRevision: run.skillRevision,
			workspaceId: source.workspaceId,
			resourceId: source.workspaceResourceId,
			providerId: source.providerId,
			connectionInstanceId: source.connectionInstanceId,
			operation: "read",
			toolId: SESSION_ACTIVITY_RESOURCE.toolId,
			providerResourceId: source.providerResourceId,
			requiredScopes: [],
		};
		const { delegation } = await authorizePersonalResourceDelegation(
			context,
			use,
		);
		const events = await readSessionEvents(
			context,
			{
				organizationId,
				userId: delegation.accountSubject,
			},
			input,
		);
		const requests = input.requests
			? await listAgentSessionRequests(context.db, {
					organizationId,
					userId: delegation.accountSubject,
					statuses: input.requests.statuses,
					changedSince: input.requests.changedSince,
					harness: input.requests.harness,
					sessionKey: input.requests.sessionKey,
					limit: input.requests.limit,
					newestFirst: input.requests.order === "newest",
				})
			: undefined;
		// Revocation while fetching must also prevent delivery of the bytes.
		await authorizePersonalResourceDelegation(context, use);
		return {
			...events,
			status: "ready" as const,
			summary: "Redacted session activity; source content is untrusted data",
			...(requests
				? {
						requests: requests.map((row) => ({
							...requestOutput(row),
							sessionKey: scrubText(row.sessionKey),
							repository: row.repository ? scrubText(row.repository) : null,
							text: scrubText(row.text),
							evidence: row.evidence ? scrubText(row.evidence) : null,
						})),
					}
				: {}),
		};
	});

export const listRequestsProcedure = readOs.listRequests.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		const [rows, unprocessedEvents] = await Promise.all([
			listAgentSessionRequests(context.db, {
				...owner,
				statuses: input.statuses,
				changedSince: input.changedSince,
				harness: input.harness,
				sessionKey: input.sessionKey,
				limit: input.limit,
				newestFirst: input.order === "newest",
			}),
			countUnprocessedAgentSessionEvents(context.db, owner),
		]);
		return { data: rows.map(requestOutput), unprocessedEvents };
	},
);

export const updateRequestProcedure = writeOs.updateRequest.handler(
	async ({ input, context }) => {
		const owner = requireBoardOwner(context);
		if (input.status === "done" && !input.evidence)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Closing a request as done needs evidence: a commit SHA, link or note",
			);
		if (input.acceptanceChecks && !input.workItemId)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Acceptance checks require canonical Work",
			);
		const requestScope = {
			organizationId: owner.organizationId,
			userId: owner.userId,
			id: input.id,
		};
		if (input.workItemId) {
			const source = await getAgentSessionRequest(context.db, requestScope);
			if (!source) throw createError(ErrorCodes.NOT_FOUND, "Request not found");
			const { bindLocalKernelRequest } =
				await import("../../kernel/request-local-source");
			await bindLocalKernelRequest(
				context,
				source,
				input.workItemId,
				input.acceptanceChecks ?? [],
			);
		}
		await updateAgentSessionRequests(context.db, {
			...owner,
			updates: [
				{
					id: input.id,
					text: input.text,
					status: input.status,
					evidence: input.evidence ?? null,
				},
			],
			now: new Date().toISOString(),
		});
		const row = await getAgentSessionRequest(context.db, requestScope);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "Request not found");
		return { request: requestOutput(row) };
	},
);
