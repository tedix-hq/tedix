import { afterEach, describe, expect, it } from "vite-plus/test";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import { runtimeProfiles, tedis } from "../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getUsableBrowserSignIn,
	keepBrowserSignIn,
	listBrowserSignIns,
	listBrowserSignInSitesForTedi,
	pruneBrowserSignIns,
	recordBrowserSignInUse,
	removeBrowserSignIn,
	renewBrowserSignInState,
	stopBrowserSignInTedi,
} from "./browser-sign-ins";

let close: (() => void | Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});

const now = "2026-12-27T10:00:00.000Z";
const later = "2027-03-27T10:00:00.000Z";
const mine = {
	organizationId: "org",
	userId: "person",
	site: "shop.example",
};
const base = { ...mine, encryptedState: "state-1", now, expiresAt: later };

async function fixture() {
	const { db, close: end } = await createMigratedPostgres();
	close = end;
	await db.insert(organizations).values([
		{ id: "org", name: "Example", slug: "example" },
		{ id: "other-org", name: "Other", slug: "other" },
	]);
	await db.insert(organizationMembers).values(
		(["person", "colleague"] as const).map((id) => ({
			id: `member-${id}`,
			organizationId: "org",
			userId: id,
			email: `${id}@example.com`,
			role: "member" as const,
			status: "active" as const,
			createdAt: now,
			updatedAt: now,
		})),
	);
	await db.insert(runtimeProfiles).values({
		id: "profile",
		name: "Example",
		slug: "example",
		publishedAt: now,
		config: {},
	});
	await db.insert(tedis).values(
		[
			["tedi-a", "org"],
			["tedi-b", "org"],
			["tedi-foreign", "other-org"],
		].map(([id, organizationId]) => ({
			id: id!,
			organizationId: organizationId!,
			name: id!,
			slug: id!,
			runtimeProfileId: "profile",
			createdAt: now,
			updatedAt: now,
		})),
	);
	return db;
}

describe("kept browser sign-ins", () => {
	it("opens only for its owner and only through a tedi the owner allowed", async () => {
		const db = await fixture();
		await keepBrowserSignIn(db, {
			...base,
			tedi: { id: "tedi-a", allowed: true },
		});
		const read = (over: object) =>
			getUsableBrowserSignIn(db, { ...mine, now, tediId: "tedi-a", ...over });
		expect(await read({})).toMatchObject({ encryptedState: "state-1" });
		expect(await read({ userId: "colleague" })).toBeUndefined();
		expect(await read({ organizationId: "other-org" })).toBeUndefined();
		expect(await read({ tediId: "tedi-b" })).toBeUndefined();
		expect(await read({ now: later })).toBeUndefined();
		// A tedi of another organization never gets a grant.
		await keepBrowserSignIn(db, {
			...base,
			tedi: { id: "tedi-foreign", allowed: true },
		});
		expect(await read({ tediId: "tedi-foreign" })).toBeUndefined();
		// Keeping again without the tick takes that tedi's permission away.
		await keepBrowserSignIn(db, {
			...base,
			tedi: { id: "tedi-a", allowed: false },
		});
		expect(await read({})).toBeUndefined();
		expect(await read({ tediId: undefined })).toBeDefined();
	});

	it("stops at once when the owner removes it, stops the tedi or leaves", async () => {
		const db = await fixture();
		const keep = (keptAt = now) =>
			keepBrowserSignIn(db, {
				...base,
				now: keptAt,
				tedi: { id: "tedi-a", allowed: true },
			});
		await keep();
		const [row] = await listBrowserSignIns(db, { ...mine, now });
		expect(row).toMatchObject({
			site: "shop.example",
			tedis: [{ id: "tedi-a", name: "tedi-a" }],
		});
		expect(row).not.toHaveProperty("encryptedState");
		const { id, keptAt } = row!;
		const colleague = { organizationId: "org", userId: "colleague", id };
		expect(await removeBrowserSignIn(db, colleague)).toBe(false);
		expect(
			await stopBrowserSignInTedi(db, { ...colleague, tediId: "tedi-a" }),
		).toBe(false);

		const use = { id, keptAt, tediId: "tedi-a", now };
		expect(await recordBrowserSignInUse(db, use)).toBe(true);
		expect(
			await stopBrowserSignInTedi(db, { ...mine, id, tediId: use.tediId }),
		).toBe(true);
		expect(await recordBrowserSignInUse(db, use)).toBe(false);

		const keptAgainAt = "2026-12-27T11:00:00.000Z";
		await keep(keptAgainAt);
		expect(await recordBrowserSignInUse(db, { ...use, now: keptAgainAt })).toBe(
			false,
		);
		expect(await removeBrowserSignIn(db, { ...mine, id })).toBe(true);
		// A tedi still holding the old browser cannot write it back.
		expect(
			await renewBrowserSignInState(db, {
				id,
				previousState: "state-1",
				encryptedState: "state-2",
			}),
		).toBe(false);
		expect(await listBrowserSignIns(db, { ...mine, now })).toEqual([]);

		await keep();
		await db.update(organizationMembers).set({ status: "deactivated" });
		expect(
			await getUsableBrowserSignIn(db, { ...mine, now, tediId: "tedi-a" }),
		).toBeUndefined();
		expect(
			await listBrowserSignInSitesForTedi(db, {
				...mine,
				tediId: "tedi-a",
				now,
			}),
		).toEqual([]);
		expect(await pruneBrowserSignIns(db, now)).toBe(1);
	});
});
