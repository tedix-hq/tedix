import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	clearConnectionGrants,
	createConnectionInstance,
	getConnectionInstance,
	listConnectedAccounts,
	listConnectionInstances,
	recordConnectionGrant,
	recordSharedAccountChecks,
	renameConnectionInstance,
	setConnectionAllowedResources,
} from "./connection-instances";

const alice = { userId: "alice" };
const bob = { userId: "bob" };
const org = { organizationId: "org-a" };
const otherOrg = { organizationId: "org-b" };

async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'Org A', 'org-a'), ('org-b', 'Org B', 'org-b')",
	);
	return {
		db,
		addSlot: (
			id: string,
			fields: Partial<
				Omit<Parameters<typeof createConnectionInstance>[1], "id">
			> = {},
		) =>
			createConnectionInstance(db, {
				id,
				ownerUserId: alice.userId,
				providerId: "microsoft",
				label: id,
				...fields,
			}),
	};
}

it("scopes slot reads and writes to their owner and provider", async () => {
	const { db, addSlot } = await fixture();
	await addSlot("personal");
	await addSlot("peer", { ownerUserId: bob.userId });
	await addSlot("shared", org);
	await addSlot("other-org", otherOrg);

	expect(
		(await listConnectionInstances(db, alice)).map(({ id }) => id),
	).toEqual(["personal"]);
	expect((await listConnectionInstances(db, org)).map(({ id }) => id)).toEqual([
		"shared",
	]);
	expect(
		await getConnectionInstance(db, bob, "personal", "microsoft"),
	).toBeUndefined();
	expect(
		await getConnectionInstance(db, alice, "personal", "google"),
	).toBeUndefined();
	expect(
		await getConnectionInstance(db, otherOrg, "shared", "microsoft"),
	).toBeUndefined();

	expect(
		await renameConnectionInstance(db, bob, "personal", "Hijacked"),
	).toEqual([]);
	expect(
		await renameConnectionInstance(db, alice, "shared", "Hijacked"),
	).toEqual([]);
	expect(await clearConnectionGrants(db, bob, "personal")).toEqual([]);
	await recordConnectionGrant(db, {
		owner: org,
		id: "shared",
		providerId: "microsoft",
		tokenId: "shared-grant",
		tokenSub: "shared-subject",
	});
	expect(await clearConnectionGrants(db, otherOrg, "shared")).toEqual([]);
	await renameConnectionInstance(db, org, "shared", "Work account");
	expect(
		await getConnectionInstance(db, org, "shared", "microsoft"),
	).toMatchObject({
		label: "Work account",
		tokenIds: ["shared-grant"],
	});
});

it("keeps a shared account's last problem until a check or a new grant clears it", async () => {
	const { db, addSlot } = await fixture();
	await addSlot("mail", org);
	await addSlot("files", org);
	await addSlot("other-org", otherOrg);
	const problems = async (owner: typeof org) =>
		(await listConnectionInstances(db, owner)).map(({ id, problem }) => [
			id,
			problem,
		]);
	await recordSharedAccountChecks(
		db,
		"org-a",
		new Map([
			["mail", "expired"],
			["files", "missing"],
			["other-org", "expired"],
		]),
	);
	expect(await problems(org)).toEqual([
		["mail", "expired"],
		["files", "missing"],
	]);
	expect(await problems(otherOrg)).toEqual([["other-org", null]]);
	// An account left out of a check keeps its state.
	await recordSharedAccountChecks(db, "org-a", new Map([["files", null]]));
	expect(await problems(org)).toEqual([
		["mail", "expired"],
		["files", null],
	]);
	await recordConnectionGrant(db, {
		owner: org,
		id: "mail",
		providerId: "microsoft",
		tokenId: "new-grant",
	});
	expect(await problems(org)).toEqual([
		["mail", null],
		["files", null],
	]);
});

it("deduplicates grant receipts and keeps the verified subject pinned after disconnect", async () => {
	const { db, addSlot } = await fixture();
	await addSlot("personal");
	const grant = {
		owner: alice,
		id: "personal",
		providerId: "microsoft",
		tokenId: "grant-a",
		tokenSub: "subject-a",
	};
	const readSlot = () =>
		getConnectionInstance(db, alice, grant.id, grant.providerId);

	await recordConnectionGrant(db, grant);
	await recordConnectionGrant(db, grant);
	await recordConnectionGrant(db, { ...grant, tokenId: "grant-b" });
	const wrongSubject = { ...grant, tokenId: "wrong", tokenSub: "subject-b" };
	expect(await recordConnectionGrant(db, wrongSubject)).toEqual([]);
	expect(
		await recordConnectionGrant(db, {
			...grant,
			tokenId: "unverified",
			tokenSub: undefined,
		}),
	).toEqual([]);
	expect((await readSlot())?.tokenIds).toEqual(["grant-a", "grant-b"]);

	await clearConnectionGrants(db, alice, grant.id);
	expect(await recordConnectionGrant(db, wrongSubject)).toEqual([]);
	expect(await readSlot()).toMatchObject({
		tokenIds: [],
		tokenSub: "subject-a",
	});
});

it("distinguishes omitted resource limits from an explicit deny-all at creation", async () => {
	const { db, addSlot } = await fixture();
	const resources = [
		{
			resourceType: "notion_page" as const,
			resourceId: "11111111-1111-4111-8111-111111111111",
		},
	];
	const notion = { ...org, providerId: "notion" };
	await addSlot("default", notion);
	await addSlot("scoped", { ...notion, allowedResources: resources });
	await addSlot("empty", { ...notion, allowedResources: [] });

	const rows = await listConnectionInstances(db, org);
	expect(
		Object.fromEntries(
			rows.map(({ id, allowedResources }) => [id, allowedResources]),
		),
	).toEqual({
		default: null,
		scoped: resources,
		empty: [],
	});
});

it("updates and revokes resource limits only for the exact organization and provider", async () => {
	const { db, addSlot } = await fixture();
	const id = "repos";
	const providerId = "github";
	await addSlot(id, { ...org, providerId });
	const policy = [
		{
			resourceType: "github_repository" as const,
			resourceId: "example/repo-x",
		},
	];
	const readLimits = async () =>
		(await getConnectionInstance(db, org, id, providerId))?.allowedResources;

	await setConnectionAllowedResources(
		db,
		org.organizationId,
		id,
		providerId,
		policy,
	);
	await setConnectionAllowedResources(
		db,
		otherOrg.organizationId,
		id,
		providerId,
		[],
	);
	await setConnectionAllowedResources(db, org.organizationId, id, "other", []);
	expect(await readLimits()).toEqual(policy);

	await setConnectionAllowedResources(
		db,
		org.organizationId,
		id,
		providerId,
		[],
	);
	expect(await readLimits()).toEqual([]);
});

it("lists granted accounts for the requested providers, organization and optional user", async () => {
	const { db, addSlot } = await fixture();
	const slots = [
		["org-drive", org.organizationId, alice.userId, "drive", true],
		["org-mail", org.organizationId, alice.userId, "mail", false],
		["other-org", otherOrg.organizationId, alice.userId, "drive", true],
		["alice-drive", undefined, alice.userId, "drive", true],
		["bob-drive", undefined, bob.userId, "drive", true],
		["alice-notes", undefined, alice.userId, "notes", true],
	] as const;
	for (const [id, organizationId, ownerUserId, providerId, granted] of slots) {
		await addSlot(id, { organizationId, ownerUserId, providerId });
		if (granted) {
			await recordConnectionGrant(db, {
				owner: organizationId ? { organizationId } : { userId: ownerUserId },
				id,
				providerId,
				tokenId: `grant-${id}`,
				tokenSub: `subject-${id}`,
			});
		}
	}
	const scope = { ...org, providerIds: ["drive", "mail"] };
	const orgAccount = { id: "org-drive", providerId: "drive", scope: "tenant" };
	const accounts = await listConnectedAccounts(db, { ...scope, ...alice });
	expect(accounts.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
		{ id: "alice-drive", providerId: "drive", scope: "user" },
		orgAccount,
	]);
	expect(await listConnectedAccounts(db, scope)).toEqual([orgAccount]);
});
