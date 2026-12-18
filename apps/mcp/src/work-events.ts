import {
	MACHINE_COMMAND_ENDED_EVENT,
	WORK_STATE_CHANGED_EVENT,
} from "@tedix/api-contract/schemas/mcp-events";
import {
	authorizeEventCaller,
	eventAuthorizationError,
	type EventCallerCredential,
} from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";
import { InteractionEventError } from "./mcp-events-errors";
import { pollUpstreamEvent } from "./upstream-events";
import {
	decodeKeyset,
	decodeSequence,
	type EventPollResult,
	encodeKeyset,
	eventArguments,
	eventReadScopes,
	feedError,
	NEXT_POLL_MS,
	type PollDependencies,
	pollPage,
} from "./work-event-arguments";
import {
	HOME_RUN_FINISHED_EVENT,
	isPollableEvent,
	isWorkLifecycleEvent,
	LANE_REQUESTED_EVENT,
	type PollableEventName,
	WORK_APPROVAL_REQUESTED_EVENT,
	WORK_INTERACTION_REQUESTED_EVENT,
	WORK_ITEM_COMMENTED_EVENT,
	WORK_LIFECYCLE_EVENTS,
} from "./work-event-definitions";

/**
 * Poll-mode MCP Events (SEP-3415) over the canonical Work and skill-run
 * ledgers. Poll is stateless on this side: the opaque cursor is a ledger
 * position, the API reads only the caller's organization, and every request
 * revalidates the human OAuth grant and the scope that gates the matching
 * tools. Events are hints; consumers re-read state before acting.
 */

/**
 * Answer one `events/poll` request. `cursor: null` returns no events and the
 * current ledger head ("start from now"); a returned cursor resumes exactly
 * after the last delivered event. A name that is not a Tedix-native event is
 * treated as a connected app's upstream event, re-exposed under the caller's
 * consumer grants.
 */
export async function pollEvent(
	env: CloudflareEnv,
	caller: Omit<EventCallerCredential, "organizationId">,
	params: Record<string, unknown>,
	dependencies: PollDependencies = { authorize: authorizeEventCaller },
): Promise<EventPollResult> {
	const name = params.name;
	if (!isPollableEvent(name))
		return pollUpstreamEvent(env, caller, params, dependencies);
	const args = eventArguments(name, params.arguments);
	const { cursor, limit } = pollPage(params);
	let authority: Awaited<ReturnType<typeof authorizeEventCaller>>;
	try {
		authority = await dependencies.authorize(
			env,
			{ ...caller, organizationId: args.organization_id },
			eventReadScopes(name),
		);
	} catch (error) {
		throw eventAuthorizationError(
			error,
			"Current human OAuth access to this organization and event is required",
		);
	}
	if (authority.organizationId !== args.organization_id)
		throw InteractionEventError.forbidden("Organization not selected");
	const page = await readEventFeed(authority.client, name, args, cursor, limit);
	return {
		...page,
		truncated: false,
		nextPollMs: NEXT_POLL_MS,
	};
}

type EventFeedClient = Awaited<
	ReturnType<typeof authorizeEventCaller>
>["client"];

/**
 * Read one page of an event's organization-bound ledger feed after `cursor`
 * (`null` returns no events and the current head). Shared by `events/poll`
 * and webhook delivery so both resume from the same opaque positions.
 */
export async function readEventFeed(
	client: Pick<EventFeedClient, "mcpEvents">,
	name: PollableEventName,
	args: Record<string, string>,
	cursor: string | null,
	limit: number,
): Promise<Pick<EventPollResult, "events" | "cursor" | "hasMore">> {
	const named = (
		events: Array<{
			eventId: string;
			timestamp: string;
			data: Record<string, unknown>;
		}>,
	) => events.map((event) => ({ ...event, name }));
	try {
		if (name === MACHINE_COMMAND_ENDED_EVENT) {
			const { workspace_id, conversation_id, source_turn_id, call_id } = args;
			if (!workspace_id || !conversation_id || !source_turn_id || !call_id)
				throw InteractionEventError.invalidParams(
					"Machine command origin is required",
				);
			const result = await client.mcpEvents.pollMachineCommandEnded({
				after: cursor === null ? null : decodeKeyset("mce1", cursor),
				workspaceId: workspace_id,
				conversationId: conversation_id,
				sourceTurnId: source_turn_id,
				callId: call_id,
			});
			return {
				events: named(result.events),
				cursor: encodeKeyset("mce1", result.after),
				hasMore: result.hasMore,
			};
		}
		if (name === HOME_RUN_FINISHED_EVENT) {
			const result = await client.mcpEvents.pollHomeRunFinished({
				after: cursor === null ? null : decodeKeyset("hrf1", cursor),
				agentSessionKey: args.agent_session_key,
				conversationId: args.conversation_id,
				limit,
			});
			return {
				events: named(result.events),
				cursor: encodeKeyset("hrf1", result.after),
				hasMore: result.hasMore,
			};
		}
		if (name === INTERACTION_REPLY_EVENT) {
			const result = await client.mcpEvents.pollWorkInteractionResponses({
				after: cursor === null ? null : decodeKeyset("wrr1", cursor),
				requestId: args.request_id,
				workItemId: args.work_item_id,
				responderType: args.responder_type as
					| "user"
					| "tedi"
					| "external_agent"
					| undefined,
				limit,
			});
			return {
				events: named(result.events),
				cursor: encodeKeyset("wrr1", result.after),
				hasMore: result.hasMore,
			};
		}
		if (name === WORK_STATE_CHANGED_EVENT) {
			const result = await client.mcpEvents.pollWorkStateChanges({
				afterSequence: cursor === null ? null : decodeSequence(cursor),
				workItemId: args.work_item_id,
				limit,
			});
			return {
				events: named(result.events),
				cursor: `wsc1.${result.afterSequence}`,
				hasMore: result.hasMore,
			};
		}
		if (isWorkLifecycleEvent(name)) {
			const { kind, prefix } = WORK_LIFECYCLE_EVENTS[name];
			const result = await client.mcpEvents.pollWorkLifecycleEvents({
				kind,
				afterSequence: cursor === null ? null : decodeSequence(cursor, prefix),
				workItemId: args.work_item_id,
				executorId: args.executor_id,
				limit,
			});
			return {
				events: named(result.events),
				cursor: `${prefix}.${result.afterSequence}`,
				hasMore: result.hasMore,
			};
		}
		if (name === WORK_APPROVAL_REQUESTED_EVENT) {
			const result = await client.mcpEvents.pollWorkApprovalRequests({
				after: cursor === null ? null : decodeKeyset("war1", cursor),
				workItemId: args.work_item_id,
				approverId: args.approver_id,
				limit,
			});
			return {
				events: named(result.events),
				cursor: encodeKeyset("war1", result.after),
				hasMore: result.hasMore,
			};
		}
		if (name === WORK_ITEM_COMMENTED_EVENT) {
			const result = await client.mcpEvents.pollWorkComments({
				after: cursor === null ? null : decodeKeyset("wcm1", cursor),
				workItemId: args.work_item_id,
				authorType: args.author_type as
					| "user"
					| "tedi"
					| "external_agent"
					| "system"
					| undefined,
				limit,
			});
			return {
				events: named(result.events),
				cursor: encodeKeyset("wcm1", result.after),
				hasMore: result.hasMore,
			};
		}
		if (
			name === WORK_INTERACTION_REQUESTED_EVENT ||
			name === LANE_REQUESTED_EVENT
		) {
			const prefix = name === LANE_REQUESTED_EVENT ? "lnr1" : "wir1";
			const result = await client.mcpEvents.pollWorkInteractionRequests({
				...(name === LANE_REQUESTED_EVENT ? { laneRequestsOnly: true } : {}),
				after:
					cursor === null
						? name === LANE_REQUESTED_EVENT
							? { at: "", id: "" }
							: null
						: decodeKeyset(prefix, cursor),
				workItemId: args.work_item_id,
				targetId: args.target_id,
				kind: args.kind as
					| "question"
					| "input"
					| "handoff"
					| "coordination"
					| undefined,
				limit,
			});
			return {
				events: named(
					name === LANE_REQUESTED_EVENT
						? result.events.map((event) => ({
								...event,
								eventId: `evt_lane_${event.data.request_id}`,
							}))
						: result.events,
				),
				cursor: encodeKeyset(prefix, result.after),
				hasMore: result.hasMore,
			};
		}
		const result = await client.mcpEvents.pollFailedSkillRuns({
			after: cursor === null ? null : decodeKeyset("srf1", cursor),
			tediId: args.tedi_id,
			skillId: args.skill_id,
			limit,
		});
		return {
			events: named(result.events),
			cursor: encodeKeyset("srf1", result.after),
			hasMore: result.hasMore,
		};
	} catch (error) {
		throw feedError(error, "Event poll unavailable");
	}
}
