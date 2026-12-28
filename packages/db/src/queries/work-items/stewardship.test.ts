import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { WorkStewardshipPolicy } from "@tedix/api-contract/schemas/work-stewardship";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createWorkItem } from "./work-item-create";
import { resolveDecisionSteward } from "./stewardship";

const orgId = "fictional-org";
const lead = "11111111-1111-4111-8111-111111111111";
const area = "22222222-2222-4222-8222-222222222222";
const fallback = "33333333-3333-4333-8333-333333333333";
const projectId = "44444444-4444-4444-8444-444444444444";
const now = "2026-10-18T00:00:00.000Z";

async function fixture(policy?: Partial<WorkStewardshipPolicy>) {
	const queries: string[] = [];
	const { db, engine, close } = await createMigratedPostgres((query) =>
		queries.push(query),
	);
	onTestFinished(close);
	const config = policy ? { enabled: true, ...policy } : undefined;
	await engine.query(
		"INSERT INTO organizations(id,name,slug,metadata) VALUES($1,$2,$3,$4), ('other','Other','other','{}')",
		[
			orgId,
			"Fictional",
			"fictional",
			JSON.stringify({ workStewardship: config }),
		],
	);
	for (const id of [lead, area, fallback])
		await engine.query(
			"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES($1,$2,$1,$1,'active')",
			[id, orgId],
		);
	await engine.query(
		"INSERT INTO projects(id,org_id,key,name,lead_tedi_id,created_at) VALUES($1,$2,'EXAMPLE','Example',$3,$4)",
		[projectId, orgId, lead, now],
	);
	const create = (input: Partial<Parameters<typeof createWorkItem>[1]> = {}) =>
		createWorkItem(db, {
			id: crypto.randomUUID(),
			orgId,
			title: "Example work",
			workKind: "coding",
			createdAt: now,
			...input,
		});
	return { engine, db, create, queries };
}

describe("organization Work stewardship on creation", () => {
	it("is opt-in and preserves explicit and human ownership", async () => {
		const disabled = await fixture({ enabled: false, defaultTediId: fallback });
		expect((await disabled.create()).stewardId).toBeNull();
		const { create } = await fixture({ defaultTediId: fallback });
		for (const input of [
			{ accountableOwnerType: "user" as const, accountableOwnerId: "person" },
			{ executorType: "human" as const, executorId: "human" },
		])
			expect((await create(input)).stewardId).toBeNull();
		expect(
			(await create({ stewardType: "tedi", stewardId: lead })).stewardId,
		).toBe(lead);
	});

	it("uses a configured project override before its lead and work-kind defaults", async () => {
		const { create } = await fixture({
			projectStewards: { [projectId]: area },
			workKindStewards: { coding: fallback },
			defaultTediId: fallback,
		});
		const item = await create({ projectId });
		expect(item.stewardType).toBe("tedi");
		expect(item.stewardId).toBe(area);
		expect(item.accountableOwnerId).toBeNull();
		expect(item.disposition).toBe("proposed");
		expect(item.acceptanceContract).toBeNull();
	});

	it("inherits a project lead, then work kind, then the org fallback", async () => {
		const { create } = await fixture({
			workKindStewards: { coding: area },
			defaultTediId: fallback,
		});
		expect((await create({ projectId })).stewardId).toBe(lead);
		expect((await create()).stewardId).toBe(area);
		expect((await create({ workKind: "research" })).stewardId).toBe(fallback);
		const withoutLead = await fixture({
			useProjectLead: false,
			defaultTediId: fallback,
		});
		expect((await withoutLead.create({ projectId })).stewardId).toBe(fallback);
	});

	it("rejects paused, retired and cross-tenant targets without another fallback", async () => {
		const { engine, create } = await fixture({
			projectStewards: { [projectId]: area },
			defaultTediId: fallback,
		});
		for (const statements of [
			["UPDATE tedis SET status = 'paused' WHERE id = $1"],
			[
				"UPDATE tedis SET status = 'active', retired_at = '2026-01-01' WHERE id = $1",
			],
			// A tedi cannot change organization, so recreate it in the other one.
			[
				"DELETE FROM tedis WHERE id = $1",
				"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES($1,'other',$1,$1,'active')",
			],
		]) {
			for (const statement of statements) await engine.query(statement, [area]);
			expect((await create({ projectId })).stewardId, statements[0]).toBeNull();
		}
	});

	it("gives no default to Work naming another organization's project", async () => {
		const { engine, create } = await fixture({ defaultTediId: fallback });
		await engine.query(
			"UPDATE projects SET org_id = 'other', lead_tedi_id = NULL WHERE id = $1",
			[projectId],
		);
		expect((await create({ projectId })).stewardId).toBeNull();
	});

	it("still creates Work when the persisted policy is malformed", async () => {
		const { create } = await fixture({ defaultTediId: "invalid" });
		expect((await create()).stewardId).toBeNull();
	});
});

describe("the designated steward tedi for an ask", () => {
	it("prefers the project steward, then the lead, then the default tedi", async () => {
		const { engine, db } = await fixture({
			projectStewards: { [projectId]: area },
			defaultTediId: fallback,
		});
		expect((await resolveDecisionSteward(db, { orgId, projectId }))?.id).toBe(
			area,
		);
		expect((await resolveDecisionSteward(db, { orgId }))?.id).toBe(fallback);
		await engine.query("UPDATE tedis SET status='paused' WHERE id=$1", [area]);
		expect((await resolveDecisionSteward(db, { orgId, projectId }))?.id).toBe(
			lead,
		);
	});

	it("finds the project through the ask's Work and refuses without a designated tedi", async () => {
		const { db, create } = await fixture({});
		const work = await create({ projectId });
		expect(
			await resolveDecisionSteward(db, { orgId, workItemId: work.id }),
		).toEqual({ id: lead, slug: lead, name: lead });
		expect(await resolveDecisionSteward(db, { orgId })).toBeNull();
		const empty = await fixture();
		expect(
			await resolveDecisionSteward(empty.db, { orgId, projectId }),
		).toBeNull();
	});

	it("reads no lead when leads are off and looks up every candidate at once", async () => {
		const reads = (queries: string[], table: string) =>
			queries.filter((query) => query.includes(`from "${table}"`)).length;
		const leadless = await fixture({
			useProjectLead: false,
			defaultTediId: fallback,
		});
		leadless.queries.length = 0;
		expect(
			(await resolveDecisionSteward(leadless.db, { orgId, projectId }))?.id,
		).toBe(fallback);
		expect(reads(leadless.queries, "projects")).toBe(0);
		expect(reads(leadless.queries, "tedis")).toBe(1);

		const { engine, db, queries } = await fixture({
			projectStewards: { [projectId]: area },
			defaultTediId: area,
		});
		await engine.query("UPDATE tedis SET display_name='Lead' WHERE id=$1", [
			lead,
		]);
		queries.length = 0;
		// The project steward is also the default, and stays ahead of the lead.
		expect((await resolveDecisionSteward(db, { orgId, projectId }))?.id).toBe(
			area,
		);
		expect(reads(queries, "tedis")).toBe(1);
		await engine.query("UPDATE tedis SET status='paused' WHERE id=$1", [area]);
		queries.length = 0;
		expect(await resolveDecisionSteward(db, { orgId, projectId })).toEqual({
			id: lead,
			slug: lead,
			name: "Lead",
		});
		expect(reads(queries, "tedis")).toBe(1);
		// A tedi of another organization never qualifies.
		await engine.query("DELETE FROM tedis WHERE id=$1", [area]);
		await engine.query(
			"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES($1,'other',$1,$1,'active')",
			[area],
		);
		await engine.query("UPDATE tedis SET retired_at=$2 WHERE id=$1", [
			lead,
			now,
		]);
		expect(await resolveDecisionSteward(db, { orgId, projectId })).toBeNull();
	});
});
