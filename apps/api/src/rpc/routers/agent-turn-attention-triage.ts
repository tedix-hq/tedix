import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { AgentTurnDefaults } from "@tedix/api-contract/schemas/agent-turn-defaults";
import type { AgentTurnAttentionKind } from "@tedix/api-contract/schemas/agent-turn-triage";
import {
	AGENT_REPLY_STEER_TURN_TYPE,
	type AgentTurnSteeringPolicy,
	type AgentTurnTriagePolicy,
	AgentTurnTriagePolicySchema,
	type AgentTurnTriagePolicyState,
} from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getAgentTurnDefaults } from "@tedix/db/queries/agent-turn-defaults";
import { getUserConfig } from "@tedix/db/queries/user-configs";
import type { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { getPreviousSessionDraftTurnType } from "@tedix/db/queries/work-items/reply-draft-reads";
import type { BaseContext } from "../orpc";
import { attentionKindOf, steeringOf } from "./agent-turn-triage-scoring";
import { verifiedActiveWorkActor } from "./work-items-principal";

export type InteractionRow = NonNullable<
	Awaited<ReturnType<typeof getWorkInteraction>>
>;

export const AGENT_TURN_TRIAGE_NAMESPACE = "work.turn-triage";

/**
 * The user who owns the policy row: the session's Tedix user id, else the
 * verified active member behind a gateway credential (the same identity the
 * draft tools use). A machine principal without a user identity has none.
 */
export async function policyUserId(
	context: BaseContext,
	organizationId: string,
): Promise<string | null> {
	if (context.userId) return context.userId;
	try {
		const actor = await verifiedActiveWorkActor(context, organizationId);
		return actor.type === "user" ? actor.id : null;
	} catch {
		return null;
	}
}

export async function readPolicyState(
	context: BaseContext,
	organizationId: string,
): Promise<AgentTurnTriagePolicyState & { defaults: AgentTurnDefaults }> {
	return readPolicyStateFor(
		context,
		await policyUserId(context, organizationId),
		organizationId,
	);
}

/** The stored policy of one user in one organization, or the defaults. */
export async function readPolicyStateFor(
	context: Pick<BaseContext, "db">,
	userId: string | null,
	organizationId: string,
): Promise<AgentTurnTriagePolicyState & { defaults: AgentTurnDefaults }> {
	const defaults = await getAgentTurnDefaults(context.db);
	const row = userId
		? await getUserConfig(context.db, {
				userId,
				namespace: AGENT_TURN_TRIAGE_NAMESPACE,
				key: organizationId,
			})
		: null;
	if (!row) {
		return {
			policy: defaults.policy,
			defaults,
			source: "default",
			revision: 0,
			updatedAt: null,
		};
	}
	const parsed = AgentTurnTriagePolicySchema.safeParse(row.value);
	if (!parsed.success)
		throw baseErrorConstructors.SERVICE_UNAVAILABLE({
			message: "Stored triage policy is invalid",
		});
	return {
		policy: parsed.data,
		defaults,
		source: "stored",
		revision: row.revision,
		updatedAt: row.updatedAt ?? null,
	};
}

/** One label's probability as triage recorded it on a captured question. */
export function recordedLabel(metadata: unknown, id: string): number | null {
	if (!isRecord(metadata) || !isRecord(metadata.triage)) return null;
	if (metadata.triage.status !== "ok" || !isRecord(metadata.triage.labels))
		return null;
	const p = metadata.triage.labels[id];
	return typeof p === "number" && p >= 0 && p <= 1 ? p : null;
}

/**
 * Cheap deterministic pre-check: the turn says in so many words that nothing
 * is needed from the user ("nothing for you to do", "no action needed",
 * "waiting on the deploy"; EN/DE/ES) and does not end on a question. Such a
 * turn is an update whatever the model says.
 */
export function saysNothingNeeded(
	text: string,
	defaults: AgentTurnDefaults,
): boolean {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const last = lines.at(-1) ?? "";
	if (/\?["')\]]*\s*$/.test(last)) return false;
	const plain = text.replace(/[*_`]/g, "").replace(/[’‘]/g, "'");
	return defaults.attention.ask.noAskPatterns.some((pattern) =>
		new RegExp(pattern, "iu").test(plain),
	);
}

/** The ask probability triage recorded on a captured question, if any. */
export function recordedAskProbability(
	metadata: unknown,
	defaults: AgentTurnDefaults,
): number | null {
	return recordedLabel(metadata, defaults.attention.ask.id);
}

/** Whether triage judged a captured question's turn off track. */
export function isOffTrack(
	steering: AgentTurnSteeringPolicy | null,
	metadata: unknown,
): steering is AgentTurnSteeringPolicy {
	if (!steering) return false;
	const p = recordedLabel(metadata, steering.id);
	return p !== null && p >= steering.steerWhen.gte;
}

/**
 * What an off-track turn gets: `none` when it is on track, `steer` for a
 * steering draft, `escalate` when the session's previous question was already
 * steered (the agent kept going): it then needs the user instead.
 */
export async function steeringVerdict(
	context: Pick<BaseContext, "db">,
	policy: AgentTurnTriagePolicy,
	request: Pick<
		InteractionRow,
		"id" | "orgId" | "targetType" | "targetId" | "createdAt" | "metadata"
	>,
	defaults: AgentTurnDefaults,
): Promise<"none" | "steer" | "escalate"> {
	if (!isOffTrack(steeringOf(policy, defaults), request.metadata))
		return "none";
	const metadata = request.metadata as Record<string, unknown>;
	if (
		request.targetType !== "user" ||
		!request.targetId ||
		typeof metadata.sessionId !== "string" ||
		!metadata.sessionId
	)
		return "steer";
	const previous = await getPreviousSessionDraftTurnType(context.db, {
		orgId: request.orgId,
		interactionId: request.id,
		targetUserId: request.targetId,
		sessionId: metadata.sessionId,
		createdAt: request.createdAt,
	});
	return previous === AGENT_REPLY_STEER_TURN_TYPE ? "escalate" : "steer";
}

export function askedAttention(
	metadata: unknown,
	defaults: AgentTurnDefaults,
): AgentTurnAttentionKind | null {
	const asks = recordedAskProbability(metadata, defaults);
	return asks === null ? null : attentionKindOf(asks, defaults);
}

/** The first line of a model's answer as one plain sentence, or null. */
export function cleanNeed(
	text: string | null,
	maxChars: number,
): string | null {
	const line = (text ?? "")
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find(Boolean);
	if (!line) return null;
	const plain = line
		.replace(/[*_`#>]/g, "")
		.replace(/^["'“]+|["'”]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!plain) return null;
	return plain.length > maxChars ? `${plain.slice(0, maxChars - 1)}…` : plain;
}
