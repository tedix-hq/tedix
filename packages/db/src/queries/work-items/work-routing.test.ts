import { WorkStewardshipPolicySchema } from "@tedix/api-contract/schemas/work-stewardship";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	listRoutableWork,
	listWorkRoutingOrgs,
	recordWorkRouting,
} from "./work-routing";

const T0 = "2026-10-26T08:00:00.000Z";
const NOW = "2026-10-27T08:00:00.000Z";
const CMO = "00000000-0000-4000-8000-0000000000c1";
const LEAD = "00000000-0000-4000-8000-0000000000c2";
const RETIRED = "00000000-0000-4000-8000-0000000000c3";
const PROJECT = "00000000-0000-4000-8000-0000000000a1";

const policy = WorkStewardshipPolicySchema.parse({
	enabled: true,
	workKindStewards: { research: CMO },
	autoRoute: { enabled: true },
});

async function seed() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations(id,name,slug,metadata) VALUES('orchard','Orchard','orchard',$1)",
		[{ workStewardship: policy }],
	);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug,metadata) VALUES('meadow','Meadow','meadow','{"workStewardship":{"enabled":true}}');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${CMO}','orchard','Wren','wren','active');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${LEAD}','orchard','Lark','lark','active');
		INSERT INTO tedis(id,organization_id,name,slug,status,retired_at) VALUES('${RETIRED}','orchard','Old','old','active','${T0}');
		INSERT INTO projects(id,org_id,key,name,lead_tedi_id,created_at) VALUES('${PROJECT}','orchard','GROW','Growth','${LEAD}','${T0}');
	`);
	let minute = 0;
	const done = { version: 1, doneLooksLike: "A short memo" };
	const add = (
		id: string,
		overrides: Partial<{
			disposition: string;
			kind: string;
			project: string | null;
			steward: string | null;
			startAt: string | null;
			contract: typeof done | null;
		}> = {},
	) =>
		engine.query(
			`INSERT INTO work_items(id,org_id,title,disposition,work_kind,project_id,steward_type,steward_id,start_at,acceptance_contract,created_at,admission_spec_revision)
			VALUES($1,'orchard',$2,$3,$4,$5,$6,$7,$8,$9,$10,'revision-1')`,
			[
				id,
				`Item ${id}`,
				overrides.disposition ?? "accepted",
				overrides.kind ?? "research",
				overrides.project ?? null,
				overrides.steward ? "tedi" : null,
				overrides.steward ?? null,
				overrides.startAt ?? null,
				overrides.contract === undefined ? done : overrides.contract,
				new Date(Date.parse(T0) + minute++ * 60_000).toISOString(),
			],
		);
	await add("a-kind");
	await add("b-lead", { kind: "document", project: PROJECT });
	await add("c-steward", { kind: "document", steward: CMO });
	await add("coding", { kind: "coding" });
	await add("executor");
	await add("nodone", { contract: null });
	await add("later", { startAt: "2026-10-28T08:00:00.000Z" });
	await add("proposed", { disposition: "proposed" });
	await add("retired", { steward: RETIRED });
	await add("noroute", { kind: "operations" });
	await add("live");
	await engine.exec(`
		UPDATE work_items SET executor_type='external_agent', executor_id='codex' WHERE id='executor';
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ('admission','orchard','live',1,'revision-1','tedi','${CMO}','admitted','${NOW}','2026-10-27T09:00:00.000Z','${NOW}');
		INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at)
		VALUES ('att','admission','live','orchard','tedi','${CMO}','running',1,'${NOW}','${NOW}','2026-10-27T09:00:00.000Z');
	`);
	return db;
}

describe("work routing queries", () => {
	it("lists only organizations that turned automatic routing on", async () => {
		const db = await seed();
		expect(await listWorkRoutingOrgs(db)).toEqual([
			{ orgId: "orchard", policy: expect.objectContaining({ enabled: true }) },
		]);
	});

	it("returns waiting non-coding Work with the tedi that stewards it", async () => {
		const db = await seed();
		const rows = await listRoutableWork(db, {
			orgId: "orchard",
			policy,
			now: NOW,
			limit: 25,
		});
		expect(
			Object.fromEntries(rows.map((row) => [row.id, row.tediSlug])),
		).toEqual({ "a-kind": "wren", "b-lead": "lark", "c-steward": "wren" });
		expect(rows.find((row) => row.id === "a-kind")).toMatchObject({
			doneWhen: "A short memo",
			workKind: "research",
			tediId: CMO,
			tediName: "Wren",
		});
	});

	it("records one routing comment and then leaves the item alone", async () => {
		const db = await seed();
		const first = await recordWorkRouting(db, {
			orgId: "orchard",
			workItemId: "a-kind",
			body: "Delegated",
			metadata: { outcome: "delegated", runId: "run-1" },
			now: NOW,
		});
		const again = await recordWorkRouting(db, {
			orgId: "orchard",
			workItemId: "a-kind",
			body: "Delegated again",
			metadata: { outcome: "delegated", runId: "run-2" },
			now: NOW,
		});
		expect(first.inserted).toBe(true);
		expect(again).toMatchObject({ inserted: false });
		expect(again.comment.metadata).toMatchObject({
			source: "work-routing",
			runId: "run-1",
		});
		const rows = await listRoutableWork(db, {
			orgId: "orchard",
			policy,
			now: NOW,
			limit: 25,
		});
		expect(rows.map((row) => row.id)).toEqual(["b-lead", "c-steward"]);
	});
});
