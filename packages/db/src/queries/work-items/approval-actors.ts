import { and, eq, isNull, sql } from "drizzle-orm";
import { DelegatedApprovalsPolicySchema } from "@tedix/api-contract/schemas/delegated-approvals";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { organizations as d1Organizations } from "../../schema/organizations";
import { tedis as d1Tedis } from "../../schema/tedis";
import type { WorkInteraction } from "../../schema/work-interactions";
import { getMemberByCanonicalUserId } from "../member-reads";
import { getOrganizationById } from "../organizations/records";
import type { InteractionActor } from "./interactions";

/** Sessions on the same credential are one requester, regardless of session id. */
export async function independentApprovalActor(
	db: DbQueryClient,
	orgId: string,
	requester: Pick<InteractionActor, "type" | "id">,
	decider: Pick<InteractionActor, "type" | "id">,
): Promise<boolean> {
	if (requester.type === decider.type && requester.id === decider.id)
		return false;
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const organizationMembers = coreTable(db, d1OrganizationMembers);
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
						sql`(${organizationMembers.userId}=${actor.id} OR ${organizationMembers.descopeUserId}=${actor.id})`,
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
 */
export async function ownerLeadAgentId(
	db: DbQueryClient,
	orgId: string,
	ownerId: string,
): Promise<string | null> {
	const organizations = coreTable(db, d1Organizations);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const [organization] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
	const lead = DelegatedApprovalsPolicySchema.safeParse(
		organization?.metadata?.delegatedApprovals,
	).data?.leadAgents[ownerId];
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
	request: Pick<WorkInteraction, "targetType" | "targetId">,
	actor: Pick<InteractionActor, "type" | "id">,
): Promise<boolean> {
	if (request.targetType === actor.type && request.targetId === actor.id)
		return true;
	return (
		actor.type === "user" &&
		request.targetType === "external_agent" &&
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
	const tedis = coreTable(db, d1Tedis);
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
