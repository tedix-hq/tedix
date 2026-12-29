import { createMigratedPostgres } from "../test/test-postgres";

import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { principalIdentities, users } from "../schema-pg/tables/organizations";
import { onTestFinished, describe, expect, it } from "vite-plus/test";
import { addMember } from "./organization-members";
import { listTedixPeople, nameForEveryone } from "./os-collaborators/people";
import {
	getUserById,
	upsertUser,
	updateUserProfile,
	upsertUserForExternalIdentity,
} from "./users";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const identity = {
	provider: "descope",
	issuer: "https://auth.example.test",
	subject: "descope-user-1",
};

async function fixture() {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	return { db };
}

describe("canonical user profiles", () => {
	it("keeps provider synchronization fill-only for managed profile fields", async () => {
		const { db } = await fixture();
		await db.insert(users).values({
			id: USER_ID,
			email: "owner@example.com",
			name: "Managed Name",
			avatarUrl: "https://images.example.test/managed",
		});
		await db.insert(principalIdentities).values({
			id: crypto.randomUUID(),
			principalType: "user",
			principalId: USER_ID,
			provider: identity.provider,
			issuer: identity.issuer,
			subject: identity.subject,
		});

		await upsertUserForExternalIdentity(db, {
			identity,
			email: "owner@example.com",
			name: "JWT Name",
			avatarUrl: "https://images.example.test/jwt",
		});

		expect(await getUserById(db, USER_ID)).toMatchObject({
			name: "Managed Name",
			avatarUrl: "https://images.example.test/managed",
		});
	});

	it("names a person from their address until they or their provider give a name", async () => {
		const { db } = await fixture();
		const email = "jane.van-doe+work@example.com";
		const signIn = (name?: string) =>
			upsertUserForExternalIdentity(db, { identity, email, name });
		const { id, name } = await signIn(email);
		expect(name).toBe("Jane Van Doe (work)");

		await db
			.insert(organizations)
			.values({ id: "org-1", name: "Test Org", slug: "test-org" });
		const member = await addMember(db, {
			organizationId: "org-1",
			userId: id,
			email,
			name: null,
			role: "member",
			status: "active",
		});
		expect(member.name).toBe("Jane Van Doe (work)");

		// Made from the address: not shown where people from outside may look.
		const [person] = await listTedixPeople(db, [identity.subject]);
		expect(person).toMatchObject({ name: member.name, nameMadeUp: true });
		expect(nameForEveryone(person)).toBeUndefined();

		// Another photo does not make the name theirs.
		await updateUserProfile(db, {
			userId: id,
			avatarUrl: "https://images.example.test/jane",
			expectedRevision: 1,
		});
		expect(await signIn("Jane Doe")).toMatchObject({
			name: "Jane Doe",
			nameMadeUp: false,
		});
		// One they saved stays, also when it reads like the made-up one.
		await updateUserProfile(db, {
			userId: id,
			name: "Jane Van Doe (work)",
			expectedRevision: 2,
		});
		expect((await signIn("Jane Doe")).name).toBe("Jane Van Doe (work)");
		expect(await db.select().from(organizationMembers)).toMatchObject([
			{ name: "Jane Van Doe (work)" },
		]);
	});

	it("increments a profile revision exactly once and rejects a stale CAS", async () => {
		const { db } = await fixture();
		await db.insert(users).values({
			id: USER_ID,
			email: "owner@example.com",
		});
		expect(
			await updateUserProfile(db, {
				userId: USER_ID,
				name: "First",
				expectedRevision: 1,
			}),
		).toMatchObject({ name: "First", profileRevision: 2 });
		expect(
			await updateUserProfile(db, {
				userId: USER_ID,
				name: "Stale",
				expectedRevision: 1,
			}),
		).toBeUndefined();
	});

	it("copies profile fields and the user timestamp on an avatar-only upsert", async () => {
		const { db } = await fixture();
		const email = "owner@example.com";
		await upsertUser(db, { id: USER_ID, email, name: "Canonical Name" });
		await db.insert(organizations).values({
			id: "org-1",
			name: "Test Org",
			slug: "test-org",
		});
		await db.insert(organizationMembers).values({
			id: "member-1",
			organizationId: "org-1",
			userId: USER_ID,
			email,
			name: "Old Name",
			updatedAt: "2026-09-25T00:00:00.000Z",
		});

		const avatarUrl = "https://images.example.test/new";
		const updated = await upsertUser(db, { id: USER_ID, email, avatarUrl });

		expect(await db.select().from(organizationMembers)).toMatchObject([
			{ name: "Canonical Name", avatarUrl, updatedAt: updated.updatedAt },
		]);
	});
});

it("preserves connection policies during provider sync and rejects provider-supplied policies", async () => {
	const { db } = await fixture();
	await upsertUser(db, {
		id: USER_ID,
		email: "owner@example.test",
		metadata: {
			connectionConsumerGrants: { forged: { mode: "all" } },
			language: "en",
		},
	});
	expect((await getUserById(db, USER_ID))?.metadata).toEqual({
		language: "en",
	});
	await db.update(users).set({
		metadata: {
			connectionConsumerGrants: {
				pinned: { mode: "selected", tediIds: [], skills: [] },
			},
		},
	});
	await upsertUser(db, {
		id: USER_ID,
		email: "owner@example.test",
		metadata: {
			language: "de",
			connectionConsumerGrants: { forged: { mode: "all" } },
		},
	});
	expect((await getUserById(db, USER_ID))?.metadata).toEqual({
		language: "de",
		connectionConsumerGrants: {
			pinned: { mode: "selected", tediIds: [], skills: [] },
		},
	});
});
