import { createMigratedPostgres } from "../test/test-postgres";
import { DatabaseSync } from "node:sqlite";
import { DeckPipelineConfigSchema } from "@tedix/api-contract/schemas/deck-pipeline";
import {
	planDeckSweep,
	type SweepCard,
} from "@tedix/api-contract/utils/deck-pipeline";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createDbQueryClient } from "../query-client";
import { decisionEdges } from "../schema/decision-graph";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { getDeckDecisionContexts } from "./deck-decision-contexts";
import { explainChain } from "./decision-chain-text";
import {
	findDuplicateCards,
	findPriorDecision,
	terminalWorkItemIds,
} from "./decision-duplicates";
import {
	type DecisionEdgeInput,
	DecisionEdgeValidationError,
	upsertDecisionEdges,
} from "./decision-edges";
import { getDecisionContext } from "./decision-graph";

const ORG = "fictional-lighthouse";
const OTHER_ORG = "fictional-harbor";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Lighthouse', 'lighthouse'), ($2, 'Harbor', 'harbor')",
		[ORG, OTHER_ORG],
	);
	return { engine, db };
}

const card = (id: string) => ({ kind: "deck_card" as const, id });
const work = (id: string) => ({ kind: "work_item" as const, id });

describe("decision graph", () => {
	it("qualifies linked cards without using another organization's answer", async () => {
		const f = await fixture();
		await f.engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES ('waiting',$1,'Waiting','accepted','2026-10-22','test'),('finished',$1,'Finished','completed','2026-10-22','test')",
			[ORG],
		);
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "same_as",
				from: card("ask"),
				to: card("answered"),
				source: "deck",
			},
			{
				kind: "card_answers",
				from: card("answered"),
				to: { kind: "decision", id: "yes" },
				source: "deck",
			},
			...["waiting", "finished"].map((id) => ({
				kind: "blocks" as const,
				from: work("request"),
				to: work(id),
				source: "work_link",
			})),
			{
				kind: "supersedes",
				from: card("replacement"),
				to: card("separate-ask"),
				source: "deck",
			},
		]);
		await upsertDecisionEdges(f.db, OTHER_ORG, [
			{
				kind: "card_answers",
				from: card("separate-ask"),
				to: { kind: "decision", id: "private" },
				source: "deck",
			},
		]);
		const contexts = await getDeckDecisionContexts(f.db, ORG, [
			{ id: "ask" },
			{ id: "separate-ask", workItemId: "request" },
		]);
		expect(contexts.get("ask")?.priorDecision?.node.id).toBe("yes");
		expect(contexts.get("separate-ask")).toMatchObject({
			blocksCount: 1,
			supersededBy: { node: card("replacement") },
		});
		expect(contexts.get("separate-ask")?.priorDecision).toBeUndefined();
	});

	it("resolves backfilled Work titles at read time without leaking other organizations", async () => {
		const f = await fixture();
		await f.engine.query(
			"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision) VALUES($1,$2,$3,'2026-10-22','test'),($4,$5,$6,'2026-10-22','test')",
			[
				"work-source",
				ORG,
				"Review launch checklist",
				"work-other",
				OTHER_ORG,
				"Private title",
			],
		);
		await upsertDecisionEdges(
			f.db,
			ORG,
			["work-source", "work-other", "work-missing"].map((id) => ({
				kind: "card_from_work",
				from: card(id),
				to: work(id),
				source: "backfill",
				note: "Source Work item",
			})),
		);
		const read = (id: string) => getDecisionContext(f.db, ORG, id);
		expect(explainChain(await read("work-source"))).toBe(
			'From Work "Review launch checklist"',
		);
		await f.engine.query("UPDATE work_items SET title = $1 WHERE id = $2", [
			"Approve launch checklist",
			"work-source",
		]);
		expect((await read("work-source")).chain[0]?.edge.note).toBe(
			"Approve launch checklist",
		);
		for (const id of ["work-other", "work-missing"]) {
			expect(explainChain(await read(id))).toBe("From a Work item");
		}
	});

	it("keeps a Work instruction in the chain without claiming the card is decided", async () => {
		const f = await fixture();
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "card_from_work",
				from: card("card-github"),
				to: work("work-github-audit"),
				source: "deck",
			},
			{
				kind: "decided_by",
				from: work("work-github-audit"),
				to: { kind: "owner_instruction", id: "instruction-rotate" },
				source: "work_comment",
			},
		]);
		const context = await getDecisionContext(f.db, ORG, "card-github");
		expect(context.chain).toContainEqual(
			expect.objectContaining({
				node: { kind: "owner_instruction", id: "instruction-rotate" },
			}),
		);
		expect(context.priorDecision).toBeUndefined();
	});

	it("upserts within SQLite's 100-bind ceiling and keeps the earliest date on retry", async () => {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(organizations, decisionEdges));
		sqlite
			.prepare("INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)")
			.run(ORG, "Lighthouse", "lighthouse");
		const db = createDbQueryClient(createD1Facade(sqlite));
		const edges: DecisionEdgeInput[] = Array.from({ length: 40 }, (_, i) => ({
			kind: "card_answers",
			from: card(`card-${i}`),
			to: { kind: "decision", id: `answer-${i}` },
			source: "deck",
			occurredAt: "2026-10-19T10:00:00Z",
		}));
		await upsertDecisionEdges(db, ORG, edges);
		await upsertDecisionEdges(db, ORG, [
			{ ...edges[0]!, occurredAt: "2026-10-21T10:00:00Z", note: "Approved" },
		]);
		expect(await db.$count(decisionEdges)).toBe(40);
		expect((await findPriorDecision(db, ORG, ["card-0"]))?.edge).toMatchObject({
			occurredAt: "2026-10-19T10:00:00.000Z",
			note: "Approved",
		});
	});

	it("rejects invalid edges without writing the batch", async () => {
		const f = await fixture();
		const valid = {
			kind: "same_as",
			from: card("c"),
			to: card("d"),
			source: "deck",
		} satisfies DecisionEdgeInput;
		const invalid: DecisionEdgeInput[] = [
			{
				kind: "card_from_work",
				from: work("w"),
				to: work("w2"),
				source: "deck",
			},
			{
				kind: "card_from_work",
				from: card("c"),
				to: card("d"),
				source: "deck",
			},
			{ ...valid, to: valid.from },
			{ ...valid, confidence: 2 },
			{ ...valid, source: " " },
			{ ...valid, occurredAt: "not a date" },
		];
		for (const edge of invalid) {
			await expect(
				upsertDecisionEdges(f.db, ORG, [valid, edge]),
			).rejects.toThrow(DecisionEdgeValidationError);
		}
		expect(await f.db.$count(coreTable(f.db, decisionEdges))).toBe(0);
	});

	it("finds the latest prior decision and never crosses organizations", async () => {
		const f = await fixture();
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "decided_by",
				from: work("work-1"),
				to: { kind: "decision", id: "decision-old" },
				source: "approval",
				occurredAt: "2026-09-01T00:00:00Z",
			},
			{
				kind: "decided_by",
				from: card("card-1"),
				to: { kind: "decision", id: "decision-new" },
				source: "approval",
				occurredAt: "2026-10-01T00:00:00Z",
			},
		]);
		await upsertDecisionEdges(f.db, OTHER_ORG, [
			{
				kind: "decided_by",
				from: work("work-1"),
				to: { kind: "decision", id: "decision-foreign" },
				source: "approval",
				occurredAt: "2026-10-20T00:00:00Z",
			},
		]);
		expect(
			(await findPriorDecision(f.db, ORG, ["work-1", "card-1"]))?.node.id,
		).toBe("decision-new");
		expect((await findPriorDecision(f.db, ORG, ["work-1"]))?.node.id).toBe(
			"decision-old",
		);
		const foreignView = await getDecisionContext(f.db, OTHER_ORG, "card-1");
		expect(foreignView.chain).toEqual([]);
		expect(foreignView.priorDecision).toBeUndefined();
	});

	it("finds duplicates by same_as in both directions", async () => {
		const f = await fixture();
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "same_as",
				from: card("card-x"),
				to: card("card-y"),
				source: "merge",
			},
			{
				kind: "same_as",
				from: card("card-z"),
				to: card("card-x"),
				source: "merge",
			},
		]);
		expect(await findDuplicateCards(f.db, ORG, "card-x")).toEqual([
			"card-y",
			"card-z",
		]);
	});

	it("counts distinct blocked items in a card's context", async () => {
		const f = await fixture();
		await f.engine.exec(`
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES
			('work-github-audit','${ORG}','Audit access','accepted','2026-10-21T08:00:00.000Z','test'),
			('work-release-train','${ORG}','Release train','accepted','2026-10-21T08:00:00.000Z','test'),
			('work-ci-runners','${ORG}','CI runners','accepted','2026-10-21T08:00:00.000Z','test')
	`);
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "card_from_work",
				from: card("card-github"),
				to: work("work-github-audit"),
				source: "deck",
			},
			...["work-release-train", "work-ci-runners"].map((id) => ({
				kind: "blocks" as const,
				from: work("work-github-audit"),
				to: work(id),
				source: "work_link",
			})),
		]);
		expect(
			(await getDecisionContext(f.db, ORG, "card-github")).blocksCount,
		).toBe(2);
		await f.engine.query(
			"UPDATE work_items SET disposition = 'completed' WHERE id = $1",
			["work-release-train"],
		);
		expect(
			(await getDecisionContext(f.db, ORG, "card-github")).blocksCount,
		).toBe(1);
		await f.engine.query(
			"UPDATE work_items SET disposition = 'cancelled' WHERE id = $1",
			["work-ci-runners"],
		);
		expect(
			(await getDecisionContext(f.db, ORG, "card-github")).blocksCount,
		).toBe(0);
		expect(
			await terminalWorkItemIds(f.db, ORG, [
				"work-github-audit",
				"work-release-train",
				"work-ci-runners",
				"work-unknown",
			]),
		).toEqual(new Set(["work-release-train", "work-ci-runners"]));
		expect(
			await terminalWorkItemIds(f.db, OTHER_ORG, ["work-ci-runners"]),
		).toEqual(new Set());
	});

	it("honors the requested hop limit and caps oversized requests", async () => {
		const f = await fixture();
		const path = ["one", "two", "three", "four", "five"];
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "card_from_work",
				from: card("start"),
				to: work("one"),
				source: "deck",
			},
			...path.slice(1).map((id, i) => ({
				kind: "evidence" as const,
				from: work(path[i]!),
				to: work(id),
				source: "work",
			})),
		]);
		const reached = async (maxHops: number) =>
			(await getDecisionContext(f.db, ORG, "start", { maxHops })).chain.map(
				(step) => step.node.id,
			);
		expect(await reached(1)).toEqual(["one"]);
		expect(await reached(99)).toEqual(["one", "two", "three", "four"]);
	});

	it("includes the previous UTC year for an answer near New Year's", () => {
		const currentYear = new Date().getUTCFullYear();
		const occurredAt = `${currentYear}-01-01T00:30:00+01:00`;
		const edge = {
			id: "e",
			kind: "card_answers" as const,
			from: card("c"),
			to: { kind: "decision" as const, id: "d" },
			source: "deck",
			confidence: 1,
			evidenceRef: null,
			note: null,
			occurredAt,
			createdAt: occurredAt,
		};
		expect(
			explainChain({
				cardId: "c",
				chain: [],
				priorDecision: { node: edge.to, edge },
				duplicates: [],
				blocksCount: 0,
			}),
		).toBe(`You answered this on 31 Dec ${currentYear - 1}`);
	});
});

it("keeps five recipient follow-ups distinct until an explicit batch replacement", async () => {
	const f = await fixture();
	const config = DeckPipelineConfigSchema.parse({});
	const cards: SweepCard[] = [];
	for (const [i, name] of ["Ada", "Bryn", "Cleo", "Dara", "Eli"].entries()) {
		const id = `follow-up-${i}`;
		await upsertDecisionEdges(f.db, ORG, [
			{
				kind: "card_from_work",
				from: card(id),
				to: work("outreach-batch"),
				source: "deck",
			},
			{
				kind: "involves",
				from: card(id),
				to: { kind: "person", id: `profile-${i}` },
				source: "deck",
			},
			{
				kind: "card_from_work",
				from: card(id),
				to: work(`owner-task-${i}`),
				source: "deck",
			},
		]);
		cards.push({
			id,
			kind: "question",
			subject: `Follow up with ${name}`,
			prompt: `Review https://example.com/people/${i}`,
			creatorType: "tedi",
			creatorId: "orchard",
			workItemId: "outreach-batch",
			workItemDisposition: "accepted",
			dueAt: null,
			expiresAt: null,
			createdAt: `2026-10-21T0${i}:00:00Z`,
			metadata: {},
			protected: false,
			askKind: "answer",
		});
	}
	for (const c of cards) c.graph = await getDecisionContext(f.db, ORG, c.id);
	const sweep = () =>
		planDeckSweep({
			cards,
			now: new Date("2026-10-22T12:00:00Z"),
			config: config.sweep,
			rules: [],
		});
	expect(cards.map((c) => c.graph?.duplicates)).toEqual([[], [], [], [], []]);
	expect(sweep().actions).toEqual([]);
	await upsertDecisionEdges(f.db, ORG, [
		{
			kind: "supersedes",
			from: card(cards[4]!.id),
			to: card(cards[0]!.id),
			source: "owner",
			evidenceRef: "work-comment:consolidate-batch",
		},
	]);
	cards[0]!.graph = await getDecisionContext(f.db, ORG, cards[0]!.id);
	expect(sweep().actions).toMatchObject([
		{
			cardId: cards[0]!.id,
			reason: "superseded",
			successorId: cards[4]!.id,
			evidenceRefs: ["work-comment:consolidate-batch"],
		},
	]);
});
