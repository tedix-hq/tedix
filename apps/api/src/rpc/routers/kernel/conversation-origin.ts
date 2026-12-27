/**
 * Kernel — conversation-origin classification.
 *
 * 14 of 16 sidebar entries under TODAY were machine traffic ("Count Tedis via
 * MCP", "Remember Number 2685", "ISOLATED_OK", "Work Board Item Count") sharing
 * one namespace with the operator's own chats. Nothing on the conversation
 * record could tell them apart: `kernel_conversations.channel` is hardcoded
 * `"home"` on every kernel write path, and `KernelRuntimeEvent` carries no
 * actor. This module is the missing discriminator.
 *
 * It classifies the REQUEST, not the text. An operator typing in Tedix OS arrives as
 * a Descope User JWT over public HTTPS; an MCP probe, CLI script, cron, tedi,
 * or coding harness arrives as one of the machine principal classes, or as a
 * user credential REPLAYED by the MCP protocol edge. Title text is never
 * consulted — a human is perfectly entitled to name a chat "ISOLATED_OK".
 *
 * Fail-safe direction is fixed and one-way: anything this module cannot place
 * is `human`. An unstamped row is human, an unauthenticated/synthetic context
 * is human, an unrecognised principal class is human. The cost of a false
 * `human` is one noisy sidebar row; the cost of a false `agent` is the
 * operator's own conversation disappearing.
 *
 * Leaf module: type-only imports plus `BaseContext`. Both `run-store.ts` (the
 * event choke point that stamps) and the conversation index (which reads
 * the stamp back off the payload) depend on it.
 */

import type { KernelConversationOrigin } from "@tedix/db/schema/kernel-conversations";
import type { BaseContext } from "../../orpc";

export type { KernelConversationOrigin };

/**
 * Set by `apps/mcp` on EVERY tool execution it forwards to apps/api
 * (`handler.ts`, unconditional). It is the only reliable "this came through
 * the MCP protocol edge" marker: `X-Tedix-Caller-Type: mcp-edge-user` cannot
 * be used, because the browser service-binding transport deliberately reuses
 * that same forwarded-human contract.
 * A browser request never carries this header.
 */
const MCP_EDGE_TOOL_ID_HEADER = "X-Tedix-Mcp-Tool-Id";

/**
 * Payload key carrying the stamp on a `message.received` event. Rides the
 * free-form `RuntimeMetadataSchema` payload (sibling to `role` / `channel` /
 * `content`) so the `KernelRuntimeEvent` envelope stays unchanged and the
 * projection is still rebuildable from the ledger.
 */
export const KERNEL_CONVERSATION_ORIGIN_PAYLOAD_KEY = "origin";

/**
 * Classify the calling principal of a Home turn.
 *
 * `human` ⇐ a Descope User JWT that did NOT arrive through the MCP edge. That
 * is the direct Tedix OS web path.
 *
 * `agent` ⇐ any of:
 * - a machine principal class (`apikey`, `m2m`, `tedi`, `service-binding`) —
 *   see docs/engineering/platform/auth.md,
 * - a gateway-verified external coding agent (Claude Code / Codex), which
 *   rides a service binding but carries its own principal id,
 * - a user credential replayed by the MCP protocol edge. `tedix ask`, Code
 *   Mode, and every MCP smoke test land here even when the underlying token
 *   is the operator's own OAuth session: the call is programmatic, and that is
 *   the traffic this stamp exists to separate.
 *
 * Anything else — including an undefined `authType`, which is what synthetic
 * and Durable-Object contexts have — is `human`.
 */
export function resolveKernelConversationOrigin(
	context: Pick<
		BaseContext,
		"authType" | "externalAgentPrincipalId" | "browserAgentSeat"
	> & {
		headers?: Headers;
	},
): KernelConversationOrigin {
	switch (context.authType) {
		case "apikey":
		case "m2m":
		case "tedi":
		case "service-binding":
			return "agent";
		default:
			break;
	}
	if (context.externalAgentPrincipalId || context.browserAgentSeat)
		return "agent";
	if (context.headers?.get(MCP_EDGE_TOOL_ID_HEADER)) return "agent";
	return "human";
}

/**
 * Whether the signed-in person started this Home turn themselves, in Tedix OS
 * or from their own coding plugin. A tedi, a skill run or an agent seat can
 * carry a person's id without being that person, so each of them is refused.
 * Unlike {@link resolveKernelConversationOrigin}, anything unclear is `false`:
 * this decides whether a write may use the person's own connected account.
 */
export function isStartedByPerson(
	context: Pick<
		BaseContext,
		| "authType"
		| "user"
		| "tediId"
		| "externalAgentPrincipalId"
		| "externalAgentSessionId"
		| "browserAgentSeat"
		| "workspaceAgentTurnId"
		| "userMembershipKind"
	> & { headers?: Headers },
): boolean {
	return (
		context.authType === "user" &&
		Boolean(context.user?.sub) &&
		!context.tediId &&
		!context.externalAgentPrincipalId &&
		!context.externalAgentSessionId &&
		!context.browserAgentSeat &&
		!context.workspaceAgentTurnId &&
		context.userMembershipKind !== "external_agent" &&
		context.userMembershipKind !== "browser_agent" &&
		!context.headers?.has("X-Tedix-Skill-Run-Id") &&
		!context.headers?.has("X-Tedix-Request-Run-Id")
	);
}

/** The org's durable main Home thread — the operator's own conversation. */
export const MAIN_HOME_CONVERSATION_ID = "home:main";

/**
 * Namespace for a machine caller's OWN default Home thread.
 *
 * Reads as "the agent surface", matching the existing `home:<surface>:<scope>`
 * keys (`home:cli:<cwd>`, `home:cli:thread:<name>`) and the `origin` column's
 * human/agent vocabulary. It is NOT the per-tedi runtime namespace: a tedi
 * conversation is `agent:main:*`, with no `home:` prefix, and the prefix alone
 * still discriminates the store that owns the transcript.
 */
const AGENT_HOME_CONVERSATION_PREFIX = "home:agent:";

/** Keep a scope segment printable and stable inside a conversation key. */
function conversationKeyScope(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.slice(0, 80);
}

/**
 * Which Home conversation an ABSENT `conversationId` means for this caller.
 *
 * `home:main` is the operator's durable thread — the one a human reads in Tedix OS.
 * Before this resolver every machine caller that omitted `conversationId`
 * inherited it, so a `ask` Code Mode probe wrote its turn INTO the
 * operator's transcript.
 *
 * Classify the REQUEST, never the text — the same rule this module's origin
 * stamp follows, and it is load-bearing here. An earlier revision of this
 * comment cited "5 of 7 user turns were probe strings" based on `LIVE_*`-looking
 * message text; four of those five turns were in fact the OPERATOR's own,
 * `source=os.home` with their email attached, typed while hand-running
 * validation. Any cleanup keyed on marker text would have deleted their words.
 *
 * So an agent caller's default is its OWN thread instead, scoped by the
 * narrowest stable identity available. Deliberately NOT applied to reads: a
 * probe writing into the operator's thread is the defect, whereas an agent
 * READING `home:main` is both harmless and often the point (checking what the
 * operator asked). Reads keep the `home:main` default; a caller that wants its
 * own thread back passes the key `ask` returned.
 *
 * Fail-safe direction is inherited from `resolveKernelConversationOrigin`:
 * anything unclassifiable is `human`, so an unknown caller still lands on
 * `home:main` rather than having its turn hidden from the operator.
 */
export function defaultHomeConversationIdForCaller(
	context: Pick<
		BaseContext,
		"authType" | "externalAgentPrincipalId" | "tediId" | "browserAgentSeat"
	> & { headers?: Headers },
): string {
	if (resolveKernelConversationOrigin(context) === "human") {
		return MAIN_HOME_CONVERSATION_ID;
	}
	// Keep each verified browser seat, coding agent and tedi in its own thread.
	// A user credential replayed by MCP without an agent identity uses `mcp`.
	const machineClass =
		context.authType && context.authType !== "user" ? context.authType : null;
	const scope =
		(context.browserAgentSeat
			? `browser-${context.browserAgentSeat.userId}`
			: null) ??
		context.externalAgentPrincipalId ??
		(context.tediId ? `tedi-${context.tediId}` : null) ??
		machineClass ??
		"mcp";
	return `${AGENT_HOME_CONVERSATION_PREFIX}${conversationKeyScope(scope)}`;
}

/**
 * Read the stamp back off an event payload. Returns `null` (not `"human"`)
 * when the key is absent or unrecognised, so the projection can tell "no
 * stamp on this event" from "explicitly human" and leave the column alone
 * rather than writing a default over a real value.
 */
export function kernelConversationOriginFromPayload(
	payload: Record<string, unknown> | undefined,
): KernelConversationOrigin | null {
	const value = payload?.[KERNEL_CONVERSATION_ORIGIN_PAYLOAD_KEY];
	return value === "human" || value === "agent" ? value : null;
}

/** Recover only the classes the server recorded at ingress. A user identity
 * alone cannot distinguish the browser from a credential replayed by MCP. */
export function recoverKernelConversationOrigin(turn: {
	authorId: unknown;
	authorType: unknown;
	origin: unknown;
}): KernelConversationOrigin | null {
	if (typeof turn.authorId !== "string" || !turn.authorId) return null;
	switch (turn.authorType) {
		case "api_key":
		case "external_agent":
		case "m2m":
		case "service":
		case "tedi":
			return "agent";
		case "user":
			return kernelConversationOriginFromPayload({ origin: turn.origin });
		default:
			return null;
	}
}

export type KernelConversationOpeningVerdict =
	| "proven_human"
	| "proven_agent"
	| "no_opening_turn"
	| "several_turns"
	| "unproven_author";

/**
 * What one conversation's opening turns prove. `turns` are its earliest user
 * turns up to the row's creation time. Exactly one turn carrying that exact
 * time proves anything; an older or a second turn leaves the author unknown.
 */
export function judgeKernelConversationOpening(
	createdAt: string,
	turns: readonly {
		createdAt: string;
		authorId: unknown;
		authorType: unknown;
		origin: unknown;
	}[],
): KernelConversationOpeningVerdict {
	const [turn, second] = turns;
	if (!turn) return "no_opening_turn";
	if (second) return "several_turns";
	if (turn.createdAt !== createdAt) return "no_opening_turn";
	const origin = recoverKernelConversationOrigin(turn);
	return origin ? `proven_${origin}` : "unproven_author";
}
