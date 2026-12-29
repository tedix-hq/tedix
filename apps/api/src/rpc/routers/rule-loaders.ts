import {
	LessonTriggersSchema,
	type LessonTriggers,
} from "@tedix/api-contract/schemas/agent-session-lessons";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import { getMemberByCanonicalUserId } from "@tedix/db/queries/member-reads";
import type { FactMutationUpdates } from "@tedix/db/queries/memory-graph/fact-review";
import { getRule } from "@tedix/db/queries/memory-graph/rules";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
import { auditActor } from "../audit-helpers";
import { getRequestOrganizationMembership } from "../org-membership";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { isPersonWithCurrentRole } from "../orpc-authorization";

export function ruleMetadataRecord(
	value: JsonValue | undefined | null,
): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: {};
}

function ruleTriggers(value: JsonValue | undefined): LessonTriggers | null {
	return LessonTriggersSchema.safeParse(value).data ?? null;
}

/** A change to a team rule in use; the current one stays until it is approved. */
export function ruleProposal(fact: MemoryFact): Rule["proposal"] {
	const proposal = ruleProposalRecord(fact.metadata);
	const { text, reason, source } = proposal;
	const triggers = ruleTriggers(proposal.triggers);
	return typeof text === "string" || triggers
		? {
				text: typeof text === "string" ? text : fact.content,
				triggers,
				reason: typeof reason === "string" ? reason : null,
				source: typeof source === "string" ? source : null,
			}
		: null;
}

/**
 * The metadata to save, keeping whatever the write takes out of the waiting
 * proposal. A part that becomes the rule's own was approved, not replaced.
 */
export function keepReplacedProposal(
	fact: MemoryFact,
	updates: FactMutationUpdates,
	replacedAt: string,
): FactMutationUpdates {
	const before = ruleProposalRecord(fact.metadata);
	const metadata = updates.metadata;
	if (!metadata) return updates;
	const after = ruleProposalRecord(metadata);
	const key = (value: JsonValue | undefined) =>
		JSON.stringify(ruleTriggers(value));
	const text =
		typeof before.text === "string" &&
		before.text !== after.text &&
		before.text !== (updates.content ?? fact.content)
			? before.text
			: null;
	const triggers =
		ruleTriggers(before.triggers) &&
		key(before.triggers) !== key(after.triggers) &&
		key(before.triggers) !==
			key(ruleMetadataRecord(metadata.learningFeed).triggers)
			? ruleTriggers(before.triggers)
			: null;
	if (text === null && !triggers) return updates;
	const managed = ruleMetadataRecord(metadata.managedRule);
	return {
		...updates,
		metadata: {
			...metadata,
			managedRule: {
				...managed,
				replacedProposals: [
					...storedReplacedProposals(fact),
					{
						text,
						triggers,
						reason: typeof before.reason === "string" ? before.reason : null,
						source: typeof before.source === "string" ? before.source : null,
						replacedAt,
					},
				],
			},
		},
	};
}

function ruleProposalRecord(metadata: MemoryFact["metadata"]) {
	return ruleMetadataRecord(ruleMetadataRecord(metadata?.managedRule).proposal);
}

function storedReplacedProposals(fact: MemoryFact): JsonValue[] {
	const stored = ruleMetadataRecord(
		fact.metadata?.managedRule,
	).replacedProposals;
	return Array.isArray(stored) ? stored : [];
}

function replacedProposals(fact: MemoryFact): Rule["replacedProposals"] {
	return storedReplacedProposals(fact).flatMap((stored) => {
		const { text, triggers, reason, source, replacedAt } =
			ruleMetadataRecord(stored);
		return typeof replacedAt === "string"
			? [
					{
						text: typeof text === "string" ? text : null,
						triggers: ruleTriggers(triggers),
						reason: typeof reason === "string" ? reason : null,
						source: typeof source === "string" ? source : null,
						replacedAt,
					},
				]
			: [];
	});
}

export async function resolveRuleCaller(context: BaseContext) {
	const actor = auditActor(context);
	const personal =
		context.authType === "user" &&
		!context.externalAgentPrincipalId &&
		!context.browserAgentSeat &&
		!context.tediId;
	const member =
		personal && context.user?.sub
			? await getRequestOrganizationMembership(
					context,
					context.organizationId!,
					context.user.sub,
					{ canonicalUserId: context.userId },
				)
			: context.gatewayEndUserId
				? await getMemberByCanonicalUserId(
						context.db,
						context.organizationId!,
						context.gatewayEndUserId,
					)
				: null;
	if (
		personal &&
		(member?.status !== "active" || member.kind !== "human" || !member.userId)
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An active organization membership is required",
		);
	return {
		actor,
		userId:
			member?.status === "active" && member.kind === "human"
				? member.userId
				: null,
		// An agent on this person's sign-in still manages their personal rules,
		// but a team rule needs the person in Tedix OS, with their current role:
		// there directly, or on the chat card that showed them this rule's text.
		admin:
			personal &&
			(isPersonWithCurrentRole(context) ||
				context.workspaceRuleApprovalId !== undefined) &&
			member?.status === "active" &&
			["owner", "admin"].includes(member.role),
	};
}

/**
 * Older rules kept only their last review. It counts as an approval when it
 * left the rule in use; where it happened was not recorded.
 */
export function ruleApproval(fact: MemoryFact): Rule["approval"] {
	if (fact.visibility === "private") return null;
	const state = ruleState(fact);
	if (state !== "active" && state !== "retired") return null;
	const lifecycle = ruleMetadataRecord(fact.metadata?.memoryLifecycle);
	const recorded = ruleMetadataRecord(lifecycle.approval);
	if (typeof recorded.actorId === "string" && typeof recorded.at === "string")
		return {
			actorId: recorded.actorId,
			at: recorded.at,
			surface: recorded.surface === "tedix_os" ? "tedix_os" : null,
		};
	const review = ruleMetadataRecord(lifecycle.lastReview);
	if (state !== "active" || typeof review.actorId !== "string") return null;
	// A rule in use whose only review is its writing was approved as written.
	const at =
		review.operation === undefined && review.authored === true
			? revisionsOf(fact)[0]?.writtenAt
			: ["approve", "update", "restore"].includes(String(review.operation))
				? review.at
				: undefined;
	return typeof at === "string"
		? { actorId: review.actorId, at, surface: null }
		: null;
}

function revisionsOf(
	fact: MemoryFact,
): { revision: number; value: unknown; writtenAt: string | null }[] {
	const stored = fact.metadata?.memoryAdapterRevisions;
	return (Array.isArray(stored) ? stored : []).flatMap((entry) => {
		const { revision, value, writtenAt } = ruleMetadataRecord(entry);
		return typeof revision === "number"
			? [
					{
						revision,
						value,
						writtenAt: typeof writtenAt === "string" ? writtenAt : null,
					},
				]
			: [];
	});
}

function ruleAuthorUserId(fact: MemoryFact): string | null {
	const revisions = fact.metadata?.memoryAdapterRevisions;
	const initial = ruleMetadataRecord(
		Array.isArray(revisions) ? revisions[0] : undefined,
	);
	const provenance = ruleMetadataRecord(initial.provenance);
	const actor = ruleMetadataRecord(provenance.actor);
	return actor.kind === "user" && typeof actor.id === "string"
		? actor.id
		: null;
}

function ruleState(fact: MemoryFact): Rule["state"] {
	return fact.archivedAt
		? "retired"
		: fact.reviewStatus === "confirmed" &&
			  fact.status === "active" &&
			  ["can_use_as_instruction", "requires_user_confirmation"].includes(
					fact.usePolicy ?? "",
			  )
			? "active"
			: fact.reviewStatus === "pending"
				? "pending"
				: "rejected";
}

export function toRule(fact: MemoryFact): Rule {
	const feed = ruleMetadataRecord(fact.metadata?.learningFeed);
	const managed = ruleMetadataRecord(fact.metadata?.managedRule);
	const personal = fact.visibility === "private";
	const history: Rule["history"] = revisionsOf(fact).map((r) => ({
		revision: r.revision,
		text: String(r.value),
		writtenAt: r.writtenAt,
	}));
	// Older mined lessons have no adapter revision until their first edit.
	if (!history.length)
		history.push({
			revision: 1,
			text: fact.content,
			writtenAt: fact.updatedAt,
		});
	return {
		id: fact.id,
		text: fact.content,
		scope: personal ? "personal" : "organization",
		ownerUserId:
			personal && typeof feed.ownerUserId === "string"
				? feed.ownerUserId
				: null,
		origin: managed.origin === "written" ? "written" : "mined",
		authorUserId: managed.origin === "written" ? ruleAuthorUserId(fact) : null,
		state: ruleState(fact),
		reviewStatus: fact.reviewStatus,
		revision: history.at(-1)!.revision,
		reason: typeof managed.reason === "string" ? managed.reason : null,
		source: typeof managed.source === "string" ? managed.source : fact.source,
		triggers: ruleTriggers(feed.triggers),
		proposal: ruleProposal(fact),
		replacedProposals: replacedProposals(fact),
		held: ruleMetadataRecord(feed.evidence).state === "held",
		approval: ruleApproval(fact),
		createdAt: fact.createdAt,
		updatedAt: fact.updatedAt,
		history,
	};
}

export async function loadRule(
	context: BaseContext,
	organizationId: string,
	userId: string | null,
	id: string,
) {
	const fact = await getRule(context.db, { organizationId }, userId, id);
	if (!fact) throw createError(ErrorCodes.NOT_FOUND, "Rule not found");
	return fact;
}

export function ruleProvenance(
	context: BaseContext,
	actor: ReturnType<typeof auditActor>,
) {
	return {
		actor: {
			id: actor.actorId,
			kind: actor.actorType,
			organizationId: context.organizationId!,
		},
		source: {
			surface: "rules",
			...(context.externalAgentSessionId
				? { traceId: context.externalAgentSessionId }
				: {}),
		},
	};
}
