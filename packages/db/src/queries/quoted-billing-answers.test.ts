import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { ANSWER_TABLES, withholdQuotedAnswers } from "./quoted-billing-answers";
import { createWorkItem } from "./work-items/work-item-create";
import { getWorkItemById } from "./work-items/work-item-reads";
import { updateWorkItemSpecification } from "./work-items/work-item-specification";

const NOW = new Date("2026-12-02T00:00:00.000Z");
const TASK = "Fix it.\n\nget_tedi_usage returned 4177 tokens.";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
	);
	const originals = async () =>
		(
			await engine.query<{
				source_key: string;
				record: { description: string };
			}>("SELECT source_key, record FROM withheld_records ORDER BY source_key")
		).rows.map(({ source_key, record }) => [source_key, record.description]);
	return { db, engine, originals };
}

it("stores a task without the answer it quotes, and an editor sending it back loses nothing", async () => {
	const { db, engine, originals } = await fixture();
	await createWorkItem(db, {
		id: "w",
		orgId: "org",
		title: "Item",
		description: TASK,
		acceptanceContract: { version: 1, doneLooksLike: "It is fixed." },
		createdAt: NOW.toISOString(),
	} as Parameters<typeof createWorkItem>[1]);
	const shown = (await getWorkItemById(db, "w"))!.description!;
	expect(shown).toContain("Fix it.");
	expect(shown).not.toContain("4177");
	expect(await originals()).toEqual([["w", TASK]]);
	// Readiness and settlement read keys of the contract in SQL.
	const { rows } = await engine.query(
		"SELECT acceptance_contract->>'doneLooksLike' AS done FROM work_items",
	);
	expect(rows).toEqual([{ done: "It is fixed." }]);

	await updateWorkItemSpecification(db, {
		orgId: "org",
		workItemId: "w",
		actor: { type: "user", id: "member" },
		title: "Renamed",
		description: shown,
	});
	expect(await getWorkItemById(db, "w")).toMatchObject({
		title: "Renamed",
		description: shown,
	});
	expect(await originals()).toEqual([["w", TASK]]);
});

it("keeps an older task's original when a member edits it before the clean-up", async () => {
	const { db, engine, originals } = await fixture();
	await engine.query(
		`INSERT INTO work_items(id,org_id,title,description,disposition,created_at,admission_spec_revision)
		VALUES ('w','org','Item',$1,'accepted',$2,'test')`,
		[TASK, NOW.toISOString()],
	);
	await updateWorkItemSpecification(db, {
		orgId: "org",
		workItemId: "w",
		actor: { type: "user", id: "member" },
		description: "Something else.",
	});
	expect((await getWorkItemById(db, "w"))?.description).toBe("Something else.");
	expect(await originals()).toEqual([["w", TASK]]);
});

it("cleans saved tasks once and keeps the originals", async () => {
	const { db, engine, originals } = await fixture();
	await engine.query(
		`INSERT INTO work_items(id,org_id,title,description,disposition,created_at,admission_spec_revision)
		VALUES ('w','org','Item',$1,'accepted','2026-11-30T00:00:00.000Z','test'),
			('x','org','Item','Call get_org_usage first.','accepted','2026-11-30T00:00:00.000Z','test')`,
		[TASK],
	);
	const items = ANSWER_TABLES.find(({ table }) => table === "work_items")!;
	const pass = (countBefore?: Date) =>
		withholdQuotedAnswers(db, items, "", {
			now: NOW,
			...(countBefore && { countBefore }),
		});
	expect(await pass(NOW)).toEqual({ matched: 1, next: null });
	expect((await getWorkItemById(db, "w"))?.description).toBe(TASK);
	expect(await pass()).toEqual({ matched: 1, next: null });
	expect((await getWorkItemById(db, "w"))?.description).not.toContain("4177");
	expect(await pass(NOW)).toEqual({ matched: 0, next: null });
	expect(await originals()).toEqual([["w", TASK]]);
});

it("covers every table and column the clean-up of agent runs changes", () => {
	const tables = new Map(ANSWER_TABLES.map((entry) => [entry.table, entry]));
	expect(tables.size).toBe(ANSWER_TABLES.length);
	expect(tables.get("tedi_rationale_records")).toMatchObject({
		text: ["action", "rationale", "outcome"],
		json: ["evidence"],
	});
	expect(tables.get("memory_facts")).toMatchObject({
		text: ["content", "summary"],
		json: ["metadata"],
	});
});

it("takes a quoted answer out of an agent's saved reasons and keeps the original", async () => {
	const { db, engine } = await fixture();
	await engine.exec(
		"INSERT INTO tedis (id,organization_id,name,slug) VALUES ('t','org','T','t')",
	);
	await engine.query(
		`INSERT INTO tedi_rationale_records(id,tedi_id,org_id,action,rationale,evidence,created_at)
		VALUES ('r','t','org','Report usage',$1,'{"source":"kept"}','2026-12-20T00:00:00.000Z')`,
		["get_tedi_usage returned 4177 tokens."],
	);
	const reasons = ANSWER_TABLES.find(
		({ table }) => table === "tedi_rationale_records",
	)!;
	expect(await withholdQuotedAnswers(db, reasons, "", { now: NOW })).toEqual({
		matched: 1,
		next: null,
	});
	const { rows } = await engine.query<{ rationale: string; evidence: object }>(
		"SELECT rationale, evidence FROM tedi_rationale_records",
	);
	expect(rows[0]!.rationale).not.toContain("4177");
	expect(rows[0]!.evidence).toEqual({ source: "kept" });
	const kept = await engine.query<{ rationale: string }>(
		"SELECT record->>'rationale' AS rationale FROM withheld_records",
	);
	expect(kept.rows).toEqual([
		{ rationale: "get_tedi_usage returned 4177 tokens." },
	]);
});
