import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
	ConnectionAccessRequestSchema,
	type ConnectionAccessRequest,
} from "@tedix/api-contract/schemas/connection-credentials";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { connectionInstances as d1ConnectionInstances } from "../../schema/connection-instances";
import { connectionProviders as d1ConnectionProviders } from "../../schema/connection-providers";
import { tedis as d1Tedis } from "../../schema/tedis";
import { skillEntries as d1SkillEntries } from "../../schema/cognitive";
import { createWorkItem } from "../work-items/work-item-create";
import { getWorkItemById } from "../work-items/work-item-reads";
import {
	createWorkInteraction,
	getWorkInteraction,
} from "../work-items/interactions";

export async function getConnectionAccessOwner(
	db: DbQueryClient,
	input: {
		organizationId: string;
		providerId: string;
		connectionInstanceId?: string;
		personalUserId?: string;
	},
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const connectionInstances = coreTable(db, d1ConnectionInstances);
	const instance = input.connectionInstanceId
		? (
				await db
					.select()
					.from(connectionInstances)
					.where(
						and(
							eq(connectionInstances.id, input.connectionInstanceId),
							eq(connectionInstances.providerId, input.providerId),
							input.personalUserId
								? and(
										isNull(connectionInstances.organizationId),
										eq(connectionInstances.ownerUserId, input.personalUserId),
									)
								: eq(connectionInstances.organizationId, input.organizationId),
						),
					)
					.limit(1)
			)[0]
		: undefined;
	if (input.connectionInstanceId && !instance) return undefined;
	const subject = input.personalUserId ?? instance?.ownerUserId;
	const [owner] = await db
		.select({ userId: organizationMembers.userId })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, input.organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				subject
					? eq(organizationMembers.descopeUserId, subject)
					: eq(organizationMembers.role, "owner"),
			),
		)
		.orderBy(asc(organizationMembers.id))
		.limit(1);
	return owner?.userId ?? undefined;
}

export async function createConnectionAccessRequest(
	db: DbQueryClient,
	input: ConnectionAccessRequest,
	workItemId?: string | null,
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const connectionInstances = coreTable(db, d1ConnectionInstances);
	const connectionProviders = coreTable(db, d1ConnectionProviders);
	const tedis = coreTable(db, d1Tedis);
	const skillEntries = coreTable(db, d1SkillEntries);
	const request = ConnectionAccessRequestSchema.parse(input);
	const [tedi] = await db
		.select({ name: tedis.name })
		.from(tedis)
		.where(
			and(
				eq(tedis.id, request.tediId),
				eq(tedis.organizationId, request.organizationId),
				isNull(tedis.retiredAt),
			),
		)
		.limit(1);
	if (!tedi) return;
	const key = JSON.stringify(request);
	const hash = Array.from(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
		),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
	const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
	const existing = await getWorkInteraction(db, {
		orgId: request.organizationId,
		interactionId: id,
	});
	if (existing) return existing;
	const [provider] = await db
		.select({ name: connectionProviders.name })
		.from(connectionProviders)
		.where(eq(connectionProviders.descopeAppId, request.providerId))
		.limit(1);
	const [skill] = request.skill
		? await db
				.select({ title: skillEntries.title })
				.from(skillEntries)
				.where(
					and(
						eq(skillEntries.id, request.skill.id),
						eq(skillEntries.organizationId, request.organizationId),
					),
				)
				.limit(1)
		: [];
	const [account] = request.connectionInstanceId
		? await db
				.select({ label: connectionInstances.label })
				.from(connectionInstances)
				.where(
					and(
						eq(connectionInstances.id, request.connectionInstanceId),
						eq(connectionInstances.providerId, request.providerId),
						request.scope === "user"
							? and(
									isNull(connectionInstances.organizationId),
									sql`EXISTS (SELECT 1 FROM ${organizationMembers} WHERE ${organizationMembers.userId}=${request.ownerUserId} AND ${organizationMembers.organizationId}=${request.organizationId} AND ${organizationMembers.descopeUserId}=${connectionInstances.ownerUserId})`,
								)
							: eq(connectionInstances.organizationId, request.organizationId),
					),
				)
				.limit(1)
		: [];
	const connectionName = account?.label ?? provider?.name ?? request.providerId;
	const now = new Date().toISOString();
	const consumer = request.skill
		? `${tedi.name}, running ${skill?.title ?? "a skill"} revision ${request.skill.revision},`
		: tedi.name;
	const prompt = `${consumer} needs your permission to use ${request.scope === "user" ? "your personal" : "the organization’s"} ${connectionName} connection. Approve to allow ${request.skill ? "only this skill revision" : "this tedi"}. Decline to keep access blocked.`;
	let work = workItemId
		? await getWorkItemById(db, workItemId, request.organizationId)
		: null;
	if (!work) {
		// Calls outside a skill run still need a durable Work parent for the inbox.
		work = await getWorkItemById(db, id, request.organizationId);
		if (!work) {
			try {
				work = await createWorkItem(db, {
					id,
					orgId: request.organizationId,
					title: "Connection access",
					description: prompt,
					workKind: "communication",
					riskLevel: "low",
					workClass: "maintenance",
					purposeExceptionExpiresAt: new Date(
						Date.parse(now) + 7 * 86400000,
					).toISOString(),
					accountableOwnerType: "user",
					accountableOwnerId: request.ownerUserId,
					sourceIntentId: `connection-access:${id}`,
					createdAt: now,
				});
			} catch (error) {
				work = await getWorkItemById(db, id, request.organizationId);
				if (!work) throw error;
			}
		}
	}
	return createWorkInteraction(db, {
		id,
		orgId: request.organizationId,
		workItemId: work.id,
		kind: "handoff",
		subject: `${tedi.name} requests connection access`,
		prompt,
		creator: { type: "system", id: "tedix" },
		targetType: "user",
		targetId: request.ownerUserId,
		metadata: {
			connectionAccess: request,
			reason: "Only the connection owner can allow another agent to use it",
		},
		now,
	});
}
