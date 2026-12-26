import { and, eq, sql } from "drizzle-orm";
import { jsonParameter, jsonRead, pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { userConfigs } from "../schema-pg/core";
import { getUserConfig, putUserConfig } from "./user-configs";

/**
 * Providers a person was signed in to without a named account when last seen.
 * Like connection instances, the record belongs to the sign-in subject.
 */
const recordKey = (userId: string) => ({
	userId,
	namespace: "connections.unnamed",
	key: "account",
});

/** A sign-in works in every organization, a saved API key only in its own. */
export function personalConnectionEntry(
	providerId: string,
	apiKeyOrganizationId?: string,
) {
	return apiKeyOrganizationId
		? `${apiKeyOrganizationId}:${providerId}`
		: providerId;
}

/** Null until the person's sign-ins have been listed once. */
export async function readPersonalConnections(
	db: DbQueryClient,
	userId: string,
): Promise<Set<string> | null> {
	const row = await getUserConfig(db, recordKey(userId));
	const entries = row?.value.entries;
	return Array.isArray(entries) ? new Set(entries.map(String)) : null;
}

/** Record a complete first list. An existing record is newer and is kept. */
export async function createPersonalConnections(
	db: DbQueryClient,
	userId: string,
	entries: readonly string[],
) {
	await putUserConfig(db, {
		...recordKey(userId),
		value: { entries: [...entries] },
		expectedRevision: 0,
	});
}

/** Apply changes to an existing record; a partial one would hide accounts. */
export async function updatePersonalConnections(
	db: DbQueryClient,
	userId: string,
	change: {
		connected?: readonly string[];
		disconnected?: readonly string[];
	},
) {
	const connected = change.connected ?? [];
	const changed = [...connected, ...(change.disconnected ?? [])];
	if (!changed.length) return;
	const { namespace, key } = recordKey(userId);
	await db
		.update(userConfigs)
		.set({
			value: sql`jsonb_set(${userConfigs.value}, '{entries}', ((${jsonRead(userConfigs.value, ["entries"], "json")}) - ${pgTextArray(changed)}::text[]) || ${jsonParameter(connected)})`,
			revision: sql`${userConfigs.revision} + 1`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(userConfigs.userId, userId),
				eq(userConfigs.namespace, namespace),
				eq(userConfigs.key, key),
			),
		);
}
