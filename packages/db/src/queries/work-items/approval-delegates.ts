import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { tedis } from "../../schema-pg/tables/tedis";
import { and, eq, isNull } from "drizzle-orm";
import { DelegatedApprovalsPolicySchema } from "@tedix/api-contract/schemas/delegated-approvals";
import type { DbQueryClient } from "../../query-client";
import { independentApprovalActor } from "./approval-actors";
import type { InteractionActor } from "./interaction-creation";

/** Identity and policy are read from canonical rows, never a card's actor claims. */
export async function delegatedApprover(
	db: DbQueryClient,
	p: {
		orgId: string;
		ownerId: string;
		actor: InteractionActor;
		requester?: Pick<InteractionActor, "type" | "id">;
	},
) {
	if (
		p.requester &&
		!(await independentApprovalActor(db, p.orgId, p.requester, p.actor))
	)
		return null;
	const [organization] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, p.orgId))
		.limit(1);
	const policy = DelegatedApprovalsPolicySchema.safeParse(
		organization?.metadata?.delegatedApprovals,
	).data;
	if (!policy?.enabled) return null;
	const [owner] = await db
		.select({ id: organizationMembers.id })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, p.orgId),
				eq(organizationMembers.userId, p.ownerId),
				eq(organizationMembers.status, "active"),
			),
		)
		.limit(1);
	if (!owner) return null;
	if (p.actor.type === "tedi") {
		const [tedi] = await db
			.select({
				id: tedis.id,
				name: tedis.name,
				displayName: tedis.displayName,
			})
			.from(tedis)
			.where(
				and(
					eq(tedis.organizationId, p.orgId),
					eq(tedis.id, p.actor.id),
					eq(tedis.ownerUserId, p.ownerId),
					eq(tedis.status, "active"),
					isNull(tedis.retiredAt),
				),
			)
			.limit(1);
		return tedi
			? {
					ownerId: p.ownerId,
					actorType: "tedi" as const,
					actorId: tedi.id,
					actorName: tedi.displayName ?? tedi.name,
					reason:
						"Organization policy delegates reversible internal approvals to the owner's own tedi.",
				}
			: null;
	}
	if (
		p.actor.type !== "external_agent" ||
		policy.leadAgents[p.ownerId] !== p.actor.id
	)
		return null;
	const [agent] = await db
		.select({
			id: externalAgentPrincipals.id,
			name: externalAgentPrincipals.displayName,
		})
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, p.orgId),
				eq(externalAgentPrincipals.id, p.actor.id),
				eq(externalAgentPrincipals.status, "active"),
			),
		)
		.limit(1);
	return agent
		? {
				ownerId: p.ownerId,
				actorType: "external_agent" as const,
				actorId: agent.id,
				actorName: agent.name,
				reason:
					"Organization policy delegates reversible internal approvals to the owner's designated lead agent.",
			}
		: null;
}

/** A configured lead gets first look; the owner's own active tedi is the fallback. */
export async function preferredApprovalDelegate(
	db: DbQueryClient,
	orgId: string,
	ownerId: string,
	requester: Pick<InteractionActor, "type" | "id">,
) {
	const [organization] = await db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
	const policy = DelegatedApprovalsPolicySchema.safeParse(
		organization?.metadata?.delegatedApprovals,
	).data;
	if (!policy?.enabled) return null;
	const lead = policy.leadAgents[ownerId];
	if (lead) {
		const receipt = await delegatedApprover(db, {
			orgId,
			ownerId,
			actor: { type: "external_agent", id: lead },
			requester,
		});
		if (receipt) return receipt;
	}
	const [tedi] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, orgId),
				eq(tedis.ownerUserId, ownerId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
			),
		)
		.orderBy(tedis.id)
		.limit(1);
	return tedi
		? delegatedApprover(db, {
				orgId,
				ownerId,
				actor: { type: "tedi", id: tedi.id },
				requester,
			})
		: null;
}
