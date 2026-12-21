import { withCoreStore } from "@tedix/db/core-store/scope";
import { describe, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedUnchecked,
} from "../../../../test/core-postgres";
import type { BaseContext } from "../../orpc";
import { issuePortableSnapshotTicket } from "../../../lib/portable-snapshot-ticket";
import {
	readPortableSnapshotPage,
	readPortableSnapshotPageForOrganization,
} from "./portable-snapshot";

const tediId = "a4d6765f-786b-446b-b9d1-3573b4330b9a";

async function fixture(organizationId = "org-a") {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, organizationId);
	await core.engine.query(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES ($1,$2,$3,$4)",
		[tediId, organizationId, "Tedi A", "tedi-a"],
	);
	const insertFact = (...row: (string | null)[]) =>
		core.engine.query(
			"INSERT INTO memory_facts(id,organization_id,tedi_id,content,fact_type) VALUES ($1,$2,$3,$4,$5)",
			row,
		);
	await insertFact("own", organizationId, tediId, "Owned memory", "technical");
	await insertFact("shared", organizationId, null, "Org memory", "technical");
	// Another tenant's fact, whose organization and tedi are irrelevant here.
	await seedUnchecked(
		core.engine,
		"INSERT INTO memory_facts(id,organization_id,tedi_id,content,fact_type) VALUES ('foreign','org-b','other-tedi','Foreign','technical')",
	);
	const context = {
		authType: "user",
		organizationId,
		db: core.db,
	} as BaseContext;
	return { core, context, insertFact };
}

describe("portable tedi snapshot API boundary", () => {
	it("requires a bearer before serving the bulk HTTP path", async () => {
		const { default: worker } = await import("../../../worker-app");
		const response = await worker.fetch(
			new Request(
				`https://api.tedix.dev/portable/tedis/${tediId}/snapshot/memoryFacts`,
			),
			{ API_URL: "https://api.tedix.dev" } as CloudflareEnv,
			{} as ExecutionContext,
		);
		expect(response.status).toBe(401);
	});

	it("serves only the signed tedi through the bulk HTTP path", async () => {
		const organizationId = "11111111-1111-4111-8111-111111111111";
		const { core } = await fixture(organizationId);
		const { default: worker } = await import("../../../worker-app");
		const issued = await issuePortableSnapshotTicket({
			secret: "test-master-key",
			organizationId,
			tediId,
			nowMs: Date.now(),
		});
		const env = {
			API_URL: "https://api.tedix.dev",
			SECRETS_MASTER_KEY: "test-master-key",
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
		} as CloudflareEnv;
		const response = await withCoreStore(
			env,
			() =>
				worker.fetch(
					new Request(
						`https://api.tedix.dev/portable/tedis/${tediId}/snapshot/memoryFacts?limit=500`,
						{ headers: { Authorization: `Bearer ${issued.token}` } },
					),
					env,
					{} as ExecutionContext,
				),
			undefined,
			0,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			section: "memoryFacts",
			rows: [{ id: "own", content: "Owned memory" }],
			nextAfterId: null,
		});
	});

	it("returns only the owned tedi's facts without source tenant IDs", async () => {
		const { context } = await fixture();
		const page = await readPortableSnapshotPage(context, {
			tediId,
			section: "memoryFacts",
		});
		expect(page.section).toBe("memoryFacts");
		expect(page.rows.map((row) => row.id)).toEqual(["own"]);
		expect(page.rows[0]).not.toHaveProperty("organizationId");
		expect(page.rows[0]).not.toHaveProperty("tediId");
	});

	it("preserves historical edge strengths above the current graph bound", async () => {
		const { core, context, insertFact } = await fixture();
		await insertFact("own-2", "org-a", tediId, "Another memory", "technical");
		await core.engine.query(
			"INSERT INTO memory_edges(id,source_fact_id,target_fact_id,relation_type,strength) VALUES ($1,$2,$3,$4,$5)",
			["edge-one", "own", "own-2", "related_to", 1.1060336],
		);
		const page = await readPortableSnapshotPage(context, {
			tediId,
			section: "memoryEdges",
		});
		expect(page.section).toBe("memoryEdges");
		expect(page.rows[0]?.strength).toBe(1.1060336);
	});

	it("serves a bounded bulk page beyond the Code Mode page limit", async () => {
		const { context, insertFact } = await fixture();
		for (let index = 0; index < 120; index++) {
			await insertFact(
				`own-${index}`,
				"org-a",
				tediId,
				`Memory ${index}`,
				"technical",
			);
		}
		const page = await readPortableSnapshotPageForOrganization(
			context.db,
			"org-a",
			{ tediId, section: "memoryFacts", limit: 500 },
		);
		expect(page.rows).toHaveLength(121);
		expect(page.nextAfterId).toBeNull();
		expect(page.rows.every((row) => !("organizationId" in row))).toBe(true);
	});

	it("rejects a different organization even when the tedi id is known", async () => {
		const { context } = await fixture();
		await expect(
			readPortableSnapshotPage(
				{ ...context, organizationId: "org-b" },
				{ tediId, section: "memoryFacts" },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("rejects a tedi principal from the export data path", async () => {
		const { context } = await fixture();
		await expect(
			readPortableSnapshotPage(
				{ ...context, authType: "tedi" },
				{ tediId, section: "memoryFacts" },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
