import {
	MACHINE_COMMAND_ENDED_EVENT,
	WORK_STATE_CHANGED_EVENT,
} from "@tedix/api-contract/schemas/mcp-events";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { authorizeEventCaller } from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";
import { InteractionEventError } from "./mcp-events-errors";
import {
	HOME_RUN_FINISHED_EVENT,
	isWorkLifecycleEvent,
	LANE_REQUESTED_EVENT,
	type PollableEventName,
	SKILL_RUN_FAILED_EVENT,
	WORK_APPROVAL_REQUESTED_EVENT,
	WORK_INTERACTION_REQUESTED_EVENT,
	WORK_ITEM_ASSIGNED_EVENT,
	WORK_ITEM_CLOSED_EVENT,
	WORK_ITEM_COMMENTED_EVENT,
	WORK_ITEM_CREATED_EVENT,
	WORK_LIFECYCLE_EVENTS,
} from "./work-event-definitions";

/**
 * Argument validation, opaque cursor codecs, read scopes and feed error
 * mapping shared by the native and upstream poll feeds.
 */

export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const NEXT_POLL_MS = 30_000;
const DEFAULT_MAX_EVENTS = 50;
const MAX_EVENTS = 100;

const WORK_READ_SCOPES = [
	"mcp:work.read",
	"mcp:work.write",
	"mcp:work.admin",
] as const;
const SKILL_READ_SCOPES = [
	"mcp:skills",
	"mcp:skills.read",
	"mcp:skills.write",
	"mcp:skills.admin",
] as const;
export const UPSTREAM_READ_SCOPES = [
	"mcp:apps.read",
	"mcp:apps.write",
	"mcp:apps.admin",
] as const;

const ARGUMENT_KEYS = {
	[MACHINE_COMMAND_ENDED_EVENT]: [
		"organization_id",
		"workspace_id",
		"conversation_id",
		"source_turn_id",
		"call_id",
	],
	[LANE_REQUESTED_EVENT]: ["organization_id", "work_item_id"],
	[HOME_RUN_FINISHED_EVENT]: [
		"organization_id",
		"agent_session_key",
		"conversation_id",
	],
	[INTERACTION_REPLY_EVENT]: [
		"organization_id",
		"request_id",
		"work_item_id",
		"responder_type",
	],
	[WORK_STATE_CHANGED_EVENT]: ["organization_id", "work_item_id"],
	[WORK_ITEM_CREATED_EVENT]: ["organization_id", "work_item_id"],
	[WORK_ITEM_ASSIGNED_EVENT]: [
		"organization_id",
		"work_item_id",
		"executor_id",
	],
	[WORK_ITEM_CLOSED_EVENT]: ["organization_id", "work_item_id"],
	[WORK_APPROVAL_REQUESTED_EVENT]: [
		"organization_id",
		"work_item_id",
		"approver_id",
	],
	[WORK_ITEM_COMMENTED_EVENT]: [
		"organization_id",
		"work_item_id",
		"author_type",
	],
	[WORK_INTERACTION_REQUESTED_EVENT]: [
		"organization_id",
		"work_item_id",
		"target_id",
		"kind",
	],
	[SKILL_RUN_FAILED_EVENT]: ["organization_id", "tedi_id", "skill_id"],
} as const satisfies Record<PollableEventName, readonly string[]>;

type ArgumentValidator = {
	expected: string;
	accepts: (entry: string) => boolean;
	lowercase: boolean;
};

const UUID_ARGUMENT: ArgumentValidator = {
	expected: "a UUID",
	accepts: (entry) => UUID.test(entry),
	lowercase: true,
};

const freeText = (expected: string): ArgumentValidator => ({
	expected,
	accepts: () => true,
	lowercase: false,
});

const oneOf = (...values: string[]): ArgumentValidator => ({
	expected: `one of ${values.join(", ")}`,
	accepts: (entry) => values.includes(entry),
	lowercase: false,
});

/** Keys not listed here must be UUIDs. */
const ARGUMENT_VALIDATORS: Record<string, ArgumentValidator> = {
	responder_type: oneOf("user", "tedi", "external_agent"),
	author_type: oneOf("user", "tedi", "external_agent", "system"),
	kind: oneOf("question", "input", "handoff", "coordination"),
	approver_id: freeText("an id of 1 to 128 characters"),
	executor_id: freeText("an id of 1 to 128 characters"),
	target_id: freeText("an id of 1 to 128 characters"),
	agent_session_key: freeText("a key of 1 to 128 characters"),
	conversation_id: freeText("an id of 1 to 128 characters"),
	source_turn_id: freeText("an id of 1 to 128 characters"),
};

export function eventArguments(
	name: PollableEventName,
	value: unknown,
): Record<string, string> & { organization_id: string } {
	const allowed: readonly string[] = ARGUMENT_KEYS[name];
	if (!isRecord(value))
		throw InteractionEventError.invalidParams(
			"Arguments must be an object matching the event inputSchema",
		);
	const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
	if (unexpected.length > 0)
		throw InteractionEventError.invalidParams(
			`Unexpected argument${unexpected.length > 1 ? "s" : ""}: ${unexpected.join(", ")}. Allowed: ${allowed.join(", ")}`,
		);
	if (value.organization_id === undefined)
		throw InteractionEventError.invalidParams(
			"Missing organization_id: expected a UUID",
		);
	if (
		name === MACHINE_COMMAND_ENDED_EVENT &&
		allowed.some((key) => value[key] === undefined)
	)
		throw InteractionEventError.invalidParams(
			"Supply workspace_id, conversation_id, source_turn_id and call_id",
		);
	const result: Record<string, string> = {};
	for (const key of allowed) {
		const entry = value[key];
		if (entry === undefined) continue;
		const validator = ARGUMENT_VALIDATORS[key] ?? UUID_ARGUMENT;
		if (
			typeof entry !== "string" ||
			entry.length === 0 ||
			entry.length > 128 ||
			!validator.accepts(entry)
		)
			throw InteractionEventError.invalidParams(
				`Invalid ${key}: expected ${validator.expected}`,
			);
		result[key] = validator.lowercase ? entry.toLowerCase() : entry;
	}
	return result as Record<string, string> & { organization_id: string };
}

type Keyset = { at: string; id: string };
export function encodeKeyset(prefix: string, position: Keyset): string {
	return `${prefix}.${btoa(JSON.stringify([position.at, position.id]))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "")}`;
}

export function decodeKeyset(prefix: string, cursor: string): Keyset {
	if (!cursor.startsWith(`${prefix}.`) || cursor.length > 512)
		throw InteractionEventError.invalidParams("Invalid cursor");
	try {
		const encoded = cursor
			.slice(prefix.length + 1)
			.replaceAll("-", "+")
			.replaceAll("_", "/");
		const parsed: unknown = JSON.parse(atob(encoded));
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string"
		)
			return { at: parsed[0], id: parsed[1] };
	} catch {
		/* fall through */
	}
	throw InteractionEventError.invalidParams("Invalid cursor");
}

export function decodeSequence(cursor: string, prefix = "wsc1"): number {
	const match = new RegExp(`^${prefix}\\.(\\d{1,15})$`).exec(cursor);
	if (!match) throw InteractionEventError.invalidParams("Invalid cursor");
	return Number(match[1]);
}

export type PollDependencies = { authorize: typeof authorizeEventCaller };

export type EventPollResult = {
	events: Array<{
		eventId: string;
		name: string;
		timestamp: string;
		data: Record<string, unknown>;
	}>;
	cursor: string;
	truncated: false;
	hasMore: boolean;
	nextPollMs: number;
};

/** The resume cursor and page size of one `events/poll` request. */
export function pollPage(params: Record<string, unknown>): {
	cursor: string | null;
	limit: number;
} {
	const cursor = params.cursor ?? null;
	if (cursor !== null && typeof cursor !== "string")
		throw InteractionEventError.invalidParams("Invalid cursor");
	const maxEvents = params.maxEvents ?? DEFAULT_MAX_EVENTS;
	if (
		typeof maxEvents !== "number" ||
		!Number.isSafeInteger(maxEvents) ||
		maxEvents < 1
	)
		throw InteractionEventError.invalidParams("Invalid maxEvents");
	return { cursor, limit: Math.min(maxEvents, MAX_EVENTS) };
}

/** The read scopes that already gate the tools behind one event. */
export function eventReadScopes(name: PollableEventName): readonly string[] {
	return name === INTERACTION_REPLY_EVENT ||
		name === HOME_RUN_FINISHED_EVENT ||
		name === MACHINE_COMMAND_ENDED_EVENT
		? ["mcp:messaging.read", "mcp:messaging.write", "mcp:messaging.admin"]
		: name === SKILL_RUN_FAILED_EVENT
			? SKILL_READ_SCOPES
			: WORK_READ_SCOPES;
}

/** Reject a cursor this event's feed did not issue, without reading it. */
export function assertEventCursor(name: PollableEventName, cursor: string) {
	if (name === WORK_STATE_CHANGED_EVENT) decodeSequence(cursor);
	else if (name === MACHINE_COMMAND_ENDED_EVENT) decodeKeyset("mce1", cursor);
	else if (isWorkLifecycleEvent(name))
		decodeSequence(cursor, WORK_LIFECYCLE_EVENTS[name].prefix);
	else
		decodeKeyset(
			name === HOME_RUN_FINISHED_EVENT
				? "hrf1"
				: name === INTERACTION_REPLY_EVENT
					? "wrr1"
					: name === WORK_APPROVAL_REQUESTED_EVENT
						? "war1"
						: name === WORK_ITEM_COMMENTED_EVENT
							? "wcm1"
							: name === WORK_INTERACTION_REQUESTED_EVENT
								? "wir1"
								: name === LANE_REQUESTED_EVENT
									? "lnr1"
									: "srf1",
			cursor,
		);
}

/** Map a failed feed read to a forbidden, invalid or retryable event error. */
export function feedError(
	error: unknown,
	unavailableMessage: string,
): InteractionEventError {
	if (error instanceof InteractionEventError) return error;
	const code =
		isRecord(error) && typeof error.code === "string" ? error.code : "";
	if (code === "FORBIDDEN" || code === "UNAUTHORIZED")
		return InteractionEventError.forbidden("Forbidden");
	// An unknown id or a settled state does not change on retry; keep the API's words.
	if (
		(code === "NOT_FOUND" || code === "CONFLICT") &&
		isRecord(error) &&
		typeof error.message === "string"
	)
		return InteractionEventError.invalidParams(error.message);
	return new InteractionEventError(-32603, unavailableMessage);
}
