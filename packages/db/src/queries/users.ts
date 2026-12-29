/**
 * User Query Helpers
 * Canonical users plus provider profile-cache updates.
 */

import { nameFromEmail } from "@tedix/api-contract/utils/person-name";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { users } from "../schema-pg/tables/organizations";
import type { ExternalIdentity } from "./principal-identities";
import {
	bindPrincipalIdentity,
	resolvePrincipalIdentity,
} from "./principal-identities";

// ============================================================================
// Read Operations
// ============================================================================

type User = typeof users.$inferSelect;
type NewUser = typeof users.$inferInsert;

/** A name someone gave, unless it is only their address again. */
const givenName = (name: string | null | undefined) =>
	name && !name.includes("@") ? name.trim() || null : null;

/**
 * The name a membership starts with: the person's own profile, then the one
 * given, then one made from their address.
 */
export function memberName(person: {
	userId?: string | null;
	name?: string | null;
	email: string;
}): SQL<string | null> {
	const profile = sql`(SELECT nullif(btrim(${users.name}), '') FROM ${users} WHERE ${users.id} = ${person.userId ?? null})`;
	return sql<
		string | null
	>`coalesce(${profile}, ${givenName(person.name) ?? nameFromEmail(person.email)})`;
}

export async function getUserById(
	db: DbClient,
	id: string,
): Promise<User | undefined> {
	const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
	return user;
}

export async function updateUserProfile(
	db: DbClient,
	input: {
		userId: string;
		expectedRevision: number;
		name?: string;
		avatarUrl?: string | null;
	},
): Promise<User | undefined> {
	const now = new Date().toISOString();
	const [updated] = await db
		.update(users)
		.set({
			...(input.name !== undefined
				? { name: input.name, nameMadeUp: false }
				: {}),
			...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
			profileRevision: sql`${users.profileRevision} + 1`,
			updatedAt: now,
		})
		.where(
			and(
				eq(users.id, input.userId),
				eq(users.profileRevision, input.expectedRevision),
			),
		)
		.returning();
	return updated;
}

// ============================================================================
// Write Operations
// ============================================================================

export async function upsertUser(
	db: DbClient,
	data: Omit<NewUser, "createdAt" | "updatedAt">,
): Promise<User> {
	const now = new Date().toISOString();
	const email = data.email.toLowerCase();
	// Provider profile metadata cannot replace owner-controlled connection policies.
	const { connectionConsumerGrants: _providerGrants, ...profileMetadata } =
		data.metadata ?? {};

	const update: Partial<NewUser> = {
		email,
		updatedAt: now,
	};

	if (data.name !== undefined && data.name !== null) {
		update.name = data.name;
		update.nameMadeUp = data.nameMadeUp ?? false;
	}
	if (data.avatarUrl !== undefined && data.avatarUrl !== null)
		update.avatarUrl = data.avatarUrl;
	if (data.lastLoginAt !== undefined && data.lastLoginAt !== null)
		update.lastLoginAt = data.lastLoginAt;

	const insertValues: NewUser = {
		id: data.id,
		email,
		createdAt: now,
		updatedAt: now,
	};

	if (data.name !== undefined && data.name !== null) {
		insertValues.name = data.name;
		insertValues.nameMadeUp = data.nameMadeUp ?? false;
	}
	if (data.avatarUrl !== undefined && data.avatarUrl !== null) {
		insertValues.avatarUrl = data.avatarUrl;
	}
	if (data.metadata !== undefined && data.metadata !== null) {
		insertValues.metadata = profileMetadata;
	}
	if (data.lastLoginAt !== undefined && data.lastLoginAt !== null) {
		insertValues.lastLoginAt = data.lastLoginAt;
	}

	await db
		.insert(users)
		.values(insertValues)
		.onConflictDoUpdate({
			target: users.id,
			set: {
				...update,
				...(data.metadata != null
					? {
							metadata: sql`CASE WHEN ${users.metadata} ? 'connectionConsumerGrants'
								THEN jsonb_set(excluded.metadata, '{connectionConsumerGrants}', ${users.metadata} -> 'connectionConsumerGrants')
								ELSE excluded.metadata END`,
						}
					: {}),
			},
		});

	const saved = await getUserById(db, data.id);
	if (!saved) {
		throw new Error(`Failed to upsert user: ${data.id}`);
	}
	return saved;
}

/**
 * Upsert a user through an exact provider identity.
 *
 * The canonical id comes from the identity's principal mapping; a new user
 * receives a UUID. Once bound, changing providers never changes the id.
 */
export async function upsertUserForExternalIdentity(
	db: DbClient,
	input: {
		identity: ExternalIdentity;
		email: string;
		name?: string | null;
		avatarUrl?: string | null;
		metadata?: NewUser["metadata"];
		lastLoginAt?: string | null;
	},
): Promise<User> {
	const mapping = await resolvePrincipalIdentity(db, input.identity, {
		principalType: "user",
	});
	const userId = mapping?.principalId ?? crypto.randomUUID();
	const existing = mapping ? await getUserById(db, userId) : undefined;
	// Everyone has a name from the start, so no screen has to make one up. A
	// made-up one gives way to the provider's, or to the one the person saves.
	const given =
		(existing?.nameMadeUp ? null : existing?.name?.trim()) ||
		givenName(input.name);
	// Provider claims bootstrap missing fields only. Once a user has a display name
	// or avatar, later JWT/webhook sync must not overwrite that canonical value.
	const user = await upsertUser(db, {
		id: userId,
		email: input.email,
		name: given || nameFromEmail(input.email),
		nameMadeUp: !given,
		avatarUrl: existing?.avatarUrl ?? input.avatarUrl,
		metadata: input.metadata,
		lastLoginAt: input.lastLoginAt,
	});
	await bindPrincipalIdentity(db, {
		principalType: "user",
		principalId: user.id,
		organizationId: null,
		...input.identity,
		verifiedAt: input.lastLoginAt ?? undefined,
	});
	return user;
}
