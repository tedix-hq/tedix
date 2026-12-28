import { eq, sql } from "drizzle-orm";
import {
	ConnectionConsumerGrantsSchema,
	type ConnectionConsumerGrants,
} from "@tedix/api-contract/schemas/connection-credentials";
import type { DbQueryClient } from "../query-client";
import { users } from "../schema-pg/tables/organizations";

export function personalConnectionGrantsKey(
	organizationId: string,
	providerId: string,
	instanceId?: string,
) {
	return `${encodeURIComponent(organizationId)}:${encodeURIComponent(providerId)}:${encodeURIComponent(instanceId ?? "")}`;
}

export async function readPersonalConnectionConsumerPolicy(
	db: DbQueryClient,
	userId: string,
	organizationId: string,
	providerId: string,
	instanceId?: string,
): Promise<ConnectionConsumerGrants | null> {
	const [row] = await db
		.select({
			policy: sql`${users.metadata} -> 'connectionConsumerGrants' -> ${personalConnectionGrantsKey(organizationId, providerId, instanceId)}::text`,
		})
		.from(users)
		.where(eq(users.id, userId))
		.limit(1);
	if (!row) throw new Error("Connection owner not found");
	return row.policy === null
		? null
		: ConnectionConsumerGrantsSchema.parse(
				typeof row.policy === "string" ? JSON.parse(row.policy) : row.policy,
			);
}

export async function getPersonalConnectionConsumerGrants(
	db: DbQueryClient,
	userId: string,
	organizationId: string,
	providerId: string,
	instanceId?: string,
): Promise<ConnectionConsumerGrants> {
	return (
		(await readPersonalConnectionConsumerPolicy(
			db,
			userId,
			organizationId,
			providerId,
			instanceId,
		)) ?? { mode: "selected", tediIds: [], skills: [] }
	);
}

export async function setPersonalConnectionConsumerGrants(
	db: DbQueryClient,
	userId: string,
	organizationId: string,
	providerId: string,
	policy: ConnectionConsumerGrants,
	instanceId?: string,
) {
	const validated = ConnectionConsumerGrantsSchema.parse(policy);
	const [row] = await db
		.update(users)
		.set({
			metadata: sql`jsonb_set(coalesce(${users.metadata}, '{}'::jsonb), '{connectionConsumerGrants}', coalesce(${users.metadata} -> 'connectionConsumerGrants', '{}'::jsonb) || jsonb_build_object(${personalConnectionGrantsKey(organizationId, providerId, instanceId)}::text, ${sql.param(validated, users.metadata)}::jsonb))`,
			updatedAt: new Date().toISOString(),
		})
		.where(eq(users.id, userId))
		.returning({ id: users.id });
	return row;
}

export async function readPersonalConnectionPolicies(
	db: DbQueryClient,
	userId: string,
) {
	const [row] = await db
		.select({
			policies: sql<Record<
				string,
				unknown
			> | null>`${users.metadata} -> 'connectionConsumerGrants'`,
		})
		.from(users)
		.where(eq(users.id, userId))
		.limit(1);
	if (!row) throw new Error("Connection owner not found");
	const policies =
		typeof row.policies === "string" ? JSON.parse(row.policies) : row.policies;
	return (organizationId: string, providerId: string, instanceId?: string) => {
		const key = personalConnectionGrantsKey(
			organizationId,
			providerId,
			instanceId,
		);
		const value = policies?.[key];
		return value == null ? null : ConnectionConsumerGrantsSchema.parse(value);
	};
}
