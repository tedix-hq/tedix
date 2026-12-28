import { isMember } from "../member-subject";
import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { tedis } from "../../schema-pg/tables/tedis";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
	DelegatedApprovalsPolicySchema,
	type DelegatedApprovalsPolicy,
} from "@tedix/api-contract/schemas/delegated-approvals";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import type { WorkInteraction } from "../../schema/work-interactions";
import { getMemberByCanonicalUserId } from "../member-reads";
import { getOrganizationById } from "../organizations/records";
import type { InteractionActor } from "./interaction-creation";

/** Sessions on the same credential are one requester, regardless of session id. */
export async function independentApprovalActor(
	db: DbQueryClient,
	orgId: string,
	requester: Pick<InteractionActor, "type" | "id">,
	decider: Pick<InteractionActor, "type" | "id">,
): Promise<boolean> {
	if (requester.type === decider.type && requester.id === decider.id)
		return false;
	const credential = async (actor: Pick<InteractionActor, "type" | "id">) => {
		if (actor.type === "external_agent") {
			const [principal] = await db
				.select({
					type: externalAgentPrincipals.credentialBindingType,
					id: externalAgentPrincipals.credentialBindingId,
				})
				.from(externalAgentPrincipals)
				.where(
					and(
						eq(externalAgentPrincipals.organizationId, orgId),
						eq(externalAgentPrincipals.id, actor.id),
					),
				)
				.limit(1);
			return principal ?? null;
		}
		if (actor.type === "user") {
			const [member] = await db
				.select({ id: organizationMembers.userId })
				.from(organizationMembers)
				.where(
					and(
						eq(organizationMembers.organizationId, orgId),
						isMember(organizationMembers.userId, actor.id),
					),
				)
				.limit(1);
			return member?.id ? { type: "owner_user", id: member.id } : null;
		}
		return actor.type === "tedi" ? { type: "tedi", id: actor.id } : null;
	};
	const [from, to] = await Promise.all([
		credential(requester),
		credential(decider),
	]);
	return Boolean(from && to && (from.type !== to.type || from.id !== to.id));
}

/**
 * Retry authority comes from an active organization owner's explicit delegation.
 * The caller has already verified the agent's active session in this org.
 */
export async function isOrganizationOwnerLeadAgent(
	db: DbClient,
	orgId: string,
	agentId: string,
): Promise<boolean> {
	const org = await getOrganizationById(db, orgId);
	const policy = DelegatedApprovalsPolicySchema.safeParse(
		org?.metadata?.delegatedApprovals,
	).data;
	if (!policy?.enabled) return false;
	for (const [ownerId, leadId] of Object.entries(policy.leadAgents)) {
		if (leadId !== agentId) continue;
		const member = await getMemberByCanonicalUserId(db, orgId, ownerId);
		if (member?.status === "active" && member.role === "owner") return true;
	}
	return false;
}

/**
 * The owner's designated lead agent (`delegatedApprovals.leadAgents`) when its
 * principal is active. Routing does not need approval opt-in, so neither does this.
 * Pass `loadedPolicy` when this request already read the organization's policy.
 */
export async function ownerLeadAgentId(
	db: DbQueryClient,
	orgId: string,
	ownerId: string,
	loadedPolicy?: DelegatedApprovalsPolicy | null,
): Promise<string | null> {
	let policy = loadedPolicy;
	if (policy === undefined) {
		const [organization] = await db
			.select({ metadata: organizations.metadata })
			.from(organizations)
			.where(eq(organizations.id, orgId))
			.limit(1);
		policy = DelegatedApprovalsPolicySchema.safeParse(
			organization?.metadata?.delegatedApprovals,
		).data;
	}
	const lead = policy?.leadAgents[ownerId];
	if (!lead) return null;
	const [agent] = await db
		.select({ id: externalAgentPrincipals.id })
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, orgId),
				eq(externalAgentPrincipals.id, lead),
				eq(externalAgentPrincipals.status, "active"),
			),
		)
		.limit(1);
	return agent?.id ?? null;
}

/**
 * The asked principal answers a request; so does the owner of the lead agent
 * it is addressed to, since routing sends the owner's questions to that lead.
 */
export async function answersAsTarget(
	db: DbQueryClient,
	orgId: string,
	request: Pick<WorkInteraction, "targetType" | "targetId" | "metadata">,
	actor: Pick<InteractionActor, "type" | "id">,
): Promise<boolean> {
	if (request.targetType === actor.type && request.targetId === actor.id)
		return true;
	return (
		actor.type === "user" &&
		request.targetType === "external_agent" &&
		(request.metadata.leadQuestionOwner === undefined ||
			request.metadata.leadQuestionOwner === actor.id) &&
		!!request.targetId &&
		request.targetId === (await ownerLeadAgentId(db, orgId, actor.id))
	);
}

/** Investigation grants no approval authority, so it does not need approval opt-in. */
export async function preferredVerificationDelegate(
	db: DbQueryClient,
	orgId: string,
	ownerId: string,
	stewardId?: string,
) {
	const lead = await ownerLeadAgentId(db, orgId, ownerId);
	if (lead) return { type: "external_agent" as const, id: lead };
	const [tedi] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, orgId),
				stewardId
					? sql`(${tedis.id} = ${stewardId} OR ${tedis.ownerUserId} = ${ownerId})`
					: eq(tedis.ownerUserId, ownerId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
			),
		)
		.orderBy(
			...(stewardId
				? [sql`CASE WHEN ${tedis.id} = ${stewardId} THEN 0 ELSE 1 END`]
				: []),
			tedis.id,
		)
		.limit(1);
	return tedi ? { type: "tedi" as const, id: tedi.id } : null;
}
