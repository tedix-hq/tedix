import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";

import { principalIdentities } from "../schema/principal-identities";
import { users } from "../schema/users";
import { onTestFinished, describe, expect, it } from "vite-plus/test";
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
		await db.insert(coreTable(db, users)).values({
			id: USER_ID,
			email: "owner@example.com",
			name: "Managed Name",
			avatarUrl: "https://images.example.test/managed",
		});
		await db.insert(coreTable(db, principalIdentities)).values({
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

	it("increments a profile revision exactly once and rejects a stale CAS", async () => {
		const { db } = await fixture();
		await db.insert(coreTable(db, users)).values({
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
	await db.update(coreTable(db, users)).set({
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
