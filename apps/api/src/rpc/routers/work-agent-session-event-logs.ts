import { scrubText } from "@tedix/context-core/trace-safety";
import {
	type AgentSessionActivityScope,
	getAgentSessionActivitySnapshot,
	listAgentSessionActivity,
	listAgentSessionActivityCoverage,
} from "@tedix/db/queries/agent-session-turn-reads";
import { listWorkItemLinkedSessions } from "@tedix/db/queries/work-agent-sessions";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { agentSessionEventBodies } from "../../services/agent-session-event-bodies";
import { acceptAgentSessionEvents } from "../../services/agent-session-request-ledger";
import { boardOwnerIdentity } from "../human-panel-access";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import {
	authenticatedOs,
	requireBoardOwner,
	writeOs,
} from "./work-agent-session-layout";
import { activityRange } from "./work-agent-session-lists";
import { verifiedExternalAgent } from "./work-items-external-agent-session";

export async function readSessionEvents(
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
