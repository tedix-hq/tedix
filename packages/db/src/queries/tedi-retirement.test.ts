/**
 * Tedi retirement — migrated Postgres lifecycle.
 *
 * `DELETE FROM tedis` cascades into 48 first-order tediId-scoped tables, which
 * includes every category the customer owns: memory
 * facts, rationale records, artifacts, skills, expertise, growth snapshots.
 * `retireTedi` is the non-destructive replacement on the ordinary delete path.
 *
 * The migrated schema enforces the cascade edges exercised by the tests.
 */

import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { memoryFacts } from "../schema/memory-facts";
import { organizations } from "../schema/organizations";
import { tediRationaleRecords } from "../schema/rationale-records";
import { tedis } from "../schema/tedis";
import { deleteTedi, retireTedi } from "./tedis";
import { getTediById } from "./tedi-reads";
import { getTediByGlobalSlug } from "./tedi-slug-lookups";
import { getTedisByOrganization } from "./tedi-roster";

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
	await db.insert(coreTable(db, organizations)).values({
		id: "org-1",
		name: "Acme",
		slug: "acme",
	});
	await db.insert(coreTable(db, tedis)).values({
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
	await db.insert(coreTable(db, memoryFacts)).values([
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
	await db.insert(coreTable(db, tediRationaleRecords)).values({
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

		const retired = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});

		expect(retired?.retiredAt).toBe(RETIRED_AT);
		expect(await db.select().from(coreTable(db, memoryFacts))).toHaveLength(2);
		expect(
			await db.select().from(coreTable(db, tediRationaleRecords)),
		).toHaveLength(1);
	});

	it("proves the cascade this replaces is real: deleteTedi still destroys both", async () => {
		// Without this, the assertion above could pass against a schema whose FKs
		// were never CASCADE, and the retirement would be protecting nothing.
		const { db } = await setup();
		await seed(db);

		await deleteTedi(db, "tedi-1");

		const facts = await db.select().from(coreTable(db, memoryFacts));
		expect(facts.map((fact) => fact.id)).toEqual(["fact-org"]);
		expect(
			await db.select().from(coreTable(db, tediRationaleRecords)),
		).toHaveLength(0);
	});
});

describe("retireTedi — identity handling", () => {
	it("frees the slug for a replacement worker and preserves the original", async () => {
		const { db } = await setup();
		await seed(db);

		const retired = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});

		expect(retired?.retiredSlug).toBe("cto");
		expect(retired?.slug).toBe("cto-retired-tedi-1");

		// `uniq_tedi_slug` / `uniq_tedi_org_slug` are permanent, so this insert is
		// the real proof the name was released.
		await db.insert(coreTable(db, tedis)).values({
			id: "tedi-2",
			organizationId: "org-1",
			name: "CTO",
			slug: "cto",
		});
		expect((await getTediByGlobalSlug(db, "cto"))?.id).toBe("tedi-2");
	});

	it("pins the Durable Object instance name before renaming the slug", async () => {
		// `getTediAgentIdBySlug` derives the DO name as
		// coalesce(isolate_agent_id, slug). Renaming the slug without pinning
		// would silently repoint the retired worker at a different, empty DO.
		const { db } = await setup();
		await seed(db);

		const retired = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});

		expect(retired?.isolateAgentId).toBe("cto");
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

	it("parks the runtime at the reversible decommission posture", async () => {
		const { db } = await setup();
		await seed(db);

		const retired = await retireTedi(db, {
			tediId: "tedi-1",
			retiredAt: RETIRED_AT,
		});

		expect(retired?.status).toBe("paused");
		expect(retired?.runtimeState).toBe("archived");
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

		expect(first?.slug).toBe("cto-retired-tedi-1");
		expect(second).toBeUndefined();

		const row = await getTediById(db, "tedi-1");
		expect(row?.retiredAt).toBe(RETIRED_AT);
		expect(row?.retiredSlug).toBe("cto");
		expect(row?.slug).toBe("cto-retired-tedi-1");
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
	it("drops out of the org's live list", async () => {
		const { db } = await setup();
		await seed(db);
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });

		expect(await getTedisByOrganization(db, "org-1")).toEqual([]);
	});

	it("stays in the live list when includeRetired is set", async () => {
		const { db } = await setup();
		await seed(db);
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });

		const all = await getTedisByOrganization(db, "org-1", {
			includeRetired: true,
		});
		expect(all.map((row) => row.id)).toEqual(["tedi-1"]);
	});

	it("still resolves by id, so its retained memory stays reachable", async () => {
		const { db } = await setup();
		await seed(db);
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });

		const row = await getTediById(db, "tedi-1");
		expect(row?.id).toBe("tedi-1");

		const facts = await db.select().from(coreTable(db, memoryFacts));
		expect(facts.some((fact) => fact.tediId === "tedi-1")).toBe(true);
	});

	it("cannot be routed to by its renamed slug", async () => {
		const { db } = await setup();
		await seed(db);
		await retireTedi(db, { tediId: "tedi-1", retiredAt: RETIRED_AT });

		expect(await getTediByGlobalSlug(db, "cto")).toBeUndefined();
		expect(await getTediByGlobalSlug(db, "cto-retired-tedi-1")).toBeUndefined();
	});
});
