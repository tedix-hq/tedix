import { assert, describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import {
	auditEvents,
	chatDispatchIdempotency,
	kernelRuntimeRuns,
	memoryFacts,
	organizations,
	tediRationaleRecords,
	tedis,
} from "../schema-pg/core";

import { createMigratedPostgres } from "../test/test-postgres";

import { getTediById } from "./tedi-reads";
import { readTediObjectNames } from "./tedi-object-names";
import { getTedisByOrganization } from "./tedi-roster";
import { resolveTediRuntimeIdentity } from "./tedi-runtime-bootstrap";
import { getTediByGlobalSlug } from "./tedi-slug-lookups";
import {
	createTedi,
	deleteTedi,
	retireTedi,
	updateTedi,
	updateTediRuntimeActivity,
} from "./tedis";

const RETIRED_AT = "2026-08-16T12:00:00.000Z";

async function setup() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	return fixture;
}

async function seed(
	db: DbClient,
	options: { isolateAgentId?: string } = {},
): Promise<void> {
	await db.insert(organizations).values({
		id: "org-1",
		name: "Acme",
		slug: "acme",
	});
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "tedi-1",
		organizationId: "org-1",
		name: "CTO",
		slug: "cto",
		...(options.isolateAgentId === undefined
			? {}
			: { isolateAgentId: options.isolateAgentId }),
	});
	// Two memory rows: one tedi-scoped, one org-wide (tediId null). Both must
	// survive retirement; only the tedi-scoped one is at risk from the cascade.
	await db.insert(memoryFacts).values([
		{
			id: "fact-tedi",
			organizationId: "org-1",
			tediId: "tedi-1",
			content: "The invoice importer chokes on BOM-prefixed CSV.",
			factType: "pattern",
		},
		{
			id: "fact-org",
			organizationId: "org-1",
			tediId: null,
			content: "Acme bills in MXN.",
			factType: "strategic",
		},
	]);
	await db.insert(tediRationaleRecords).values({
		id: "rationale-1",
		tediId: "tedi-1",
		orgId: "org-1",
		action: "deploy",
		rationale: "Shipping the hotfix beat waiting for the nightly window.",
		createdAt: "2026-08-01T00:00:00.000Z",
	});
}

describe("retireTedi — memory retention", () => {
	it("keeps tedi-scoped memory and rationale that a delete would cascade away", async () => {
		const { db } = await setup();
		await seed(db);

		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });
		expect(await getTediById(db, "tedi-1")).toMatchObject({
			status: "paused",
			runtimeState: "archived",
		});
		const facts = await db.select().from(memoryFacts);
		expect(facts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "fact-tedi", tediId: "tedi-1" }),
				expect.objectContaining({ id: "fact-org", tediId: null }),
			]),
		);
		expect(await db.select().from(tediRationaleRecords)).toHaveLength(1);
	});

	it("hard purge removes the tedi's records but leaves organization memory intact", async () => {
		const { db } = await setup();
		await seed(db);

		await deleteTedi(db, "tedi-1");

		const facts = await db.select().from(memoryFacts);
		expect(facts.map((fact) => fact.id)).toEqual(["fact-org"]);
		expect(await db.select().from(tediRationaleRecords)).toHaveLength(0);
	});
});

describe("retireTedi — identity handling", () => {
	it("keeps every object name a retired or rebound tedi used", async () => {
		const { db } = await setup();
		await seed(db, { isolateAgentId: "cto-rebind-2" });
		await db.insert(auditEvents).values({
			id: "audit-1",
			organizationId: "org-1",
			actorId: "user-1",
			actorType: "user",
			action: "tedi.rebind",
			resourceType: "tedi",
			resourceId: "tedi-1",
			metadata: { previous: "cto-rebind-1", isolateAgentId: "cto-rebind-2" },
			timestamp: new Date(RETIRED_AT),
		});
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "tedi-2",
			organizationId: "org-1",
			name: "CTO",
			slug: "cto",
			status: "paused",
		});

		const names = await readTediObjectNames(db);
		expect(names).toMatchObject({
			liveSharingName: 0,
			liveOnUsedName: 1,
			owners: { cto: { tediId: "tedi-2", orgId: "org-1" } },
			edgeSlug: "cto",
			live: ["cto"],
			liveNotActive: 1,
			missingRuntimeProfiles: 0,
			retired: ["cto-rebind-2"],
		});
		expect(names.former).toEqual(
			expect.arrayContaining(["cto", "cto-rebind-1", "cto-rebind-2"]),
		);
	});

	it("frees the slug for a replacement worker and preserves the original", async () => {
		const { db } = await setup();
		await seed(db);

		const retired = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});

		assert.isDefined(retired);
		expect(retired.isolateAgentId).toBe("cto");
		expect(await getTediByGlobalSlug(db, "cto")).toBeUndefined();
		expect(await getTediByGlobalSlug(db, retired.slug)).toBeUndefined();

		await createTedi(db, {
			runtimeProfileId: "fixture-runtime",
			id: "tedi-2",
			organizationId: "org-1",
			name: "CTO",
			slug: "cto",
		});
		expect((await getTediByGlobalSlug(db, "cto"))?.id).toBe("tedi-2");
	});

	it("gives a tedi that takes a retired or purged name its own object", async () => {
		const { db } = await setup();
		await seed(db);
		await db
			.insert(organizations)
			.values({ id: "org-2", name: "Other", slug: "other" });
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });

		const reuse = (id: string) =>
			createTedi(db, {
				runtimeProfileId: "fixture-runtime",
				id,
				organizationId: "org-2",
				name: "CTO",
				slug: "cto",
			});
		expect((await reuse("tedi-2")).isolateAgentId).toBe("tedi-2");
		expect(await readTediObjectNames(db)).toMatchObject({
			live: ["tedi-2"],
			retired: ["cto"],
			liveSharingName: 0,
			liveOnUsedName: 0,
		});
		// A peer lookup by name finds the current holder, not the retired one.
		expect(await resolveTediRuntimeIdentity(db, "cto", true)).toMatchObject({
			id: "tedi-2",
			isolateAgentId: "tedi-2",
		});

		await deleteTedi(db, "tedi-2");
		expect((await reuse("tedi-3")).isolateAgentId).toBe("tedi-3");
	});

	it("counts a tedi as never used only while nothing records any use", async () => {
		const { db } = await setup();
		await seed(db);
		const ids = [
			"new",
			"rebound",
			"old",
			"undated",
			"active",
			"dispatched",
			"delegated",
		];
		for (const id of ids)
			await createTedi(db, {
				runtimeProfileId: "fixture-runtime",
				id,
				organizationId: "org-1",
				name: id,
				slug: `slug-${id}`,
			});
		await updateTedi(db, "rebound", { isolateAgentId: "rebound-rebind-1" });
		await updateTedi(db, "old", { createdAt: "2026-01-01 00:00:00" });
		await updateTedi(db, "undated", { createdAt: null });
		await updateTediRuntimeActivity(db, "active", new Date().toISOString());
		await db.insert(chatDispatchIdempotency).values({
			idempotencyKey: "key-1",
			tediId: "dispatched",
			conversationId: "conversation-1",
			createdAt: new Date().toISOString(),
		});
		await db.insert(kernelRuntimeRuns).values({
			id: "run-1",
			organizationId: "org-1",
			conversationId: "conversation-1",
			delegatedTediId: "delegated",
		} as typeof kernelRuntimeRuns.$inferInsert);
		// The seeded tedi keeps its slug as its object name, so it never counts.
		expect((await readTediObjectNames(db)).neverUsed).toEqual(["new"]);
	});

	it("does not overwrite an explicit isolateAgentId", async () => {
		const { db } = await setup();
		await seed(db, { isolateAgentId: "explicit-agent" });

		const retired = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});

		expect(retired?.isolateAgentId).toBe("explicit-agent");
	});
});

describe("retireTedi — compare-and-swap", () => {
	it("returns undefined on a second retire instead of restamping or re-renaming", async () => {
		const { db } = await setup();
		await seed(db);

		const first = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});
		const second = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: "2026-09-09T09:09:09.000Z",
		});

		assert.isDefined(first);
		expect(second).toBeUndefined();

		const row = await getTediById(db, "tedi-1");
		expect(row?.retiredAt).toBe(RETIRED_AT);
		expect(row?.retiredSlug).toBe("cto");
		expect(row?.slug).toBe(first.slug);
	});

	it("returns undefined for an unknown tedi", async () => {
		const { db } = await setup();
		await seed(db);

		expect(
			await retireTedi(db, { tediId: "missing", retiredAt: RETIRED_AT }),
		).toBeUndefined();
	});
});

describe("retired tedis are readable but not live", () => {
	it("lists the retired tedi only when includeRetired is set", async () => {
		const { db } = await setup();
		await seed(db);
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });

		expect(await getTedisByOrganization(db, "org-1")).toEqual([]);
		const all = await getTedisByOrganization(db, "org-1", {
			includeRetired: true,
		});
		expect(all.map((row) => row.id)).toEqual(["tedi-1"]);
	});
});
