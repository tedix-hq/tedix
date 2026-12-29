import { memoryFacts, memoryEdges } from "../../schema-pg/tables/memory";
import { createMigratedPostgres } from "../../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { browseMemory } from "./browse";
import { findFactBySourceHash } from "./facts";
import { forgetFact, getFactForPerson } from "./readable-by";
import { listGaps } from "./gaps";
import { getMemoryHealthFindings } from "./health-findings";
import { listRecentOrganizationMemoryRevisions } from "./memory-revisions";

async function setup() {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('orchard', 'Orchard', 'orchard'), ('other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('self', 'orchard', 'Self', 'self'), ('peer', 'orchard', 'Peer', 'peer');
	`);
	const insert = (
		id: string,
		patch: Partial<typeof memoryFacts.$inferInsert> = {},
	) =>
		pg.insert(memoryFacts).values({
			id,
			organizationId: "orchard",
			content: `Full text ${id}`,
			factType: "technical",
			confidence: 0.8,
			visibility: "org",
			createdAt: "2020-01-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
			...patch,
		});
	const read = (patch: Partial<Parameters<typeof browseMemory>[1]> = {}) =>
		browseMemory(db, {
			organizationId: "orchard",
			view: "stale",
			orderBy: "updated",
			limit: 20,
			offset: 0,
			...patch,
		});
	return { db, pg, engine, insert, read };
}

describe("memory browser reads", () => {
	it("uses last accessed or creation age, excludes archived and private/foreign facts", async () => {
		const { insert, read } = await setup();
		await insert("old");
		await insert("recently-used", { lastAccessedAt: new Date().toISOString() });
		await insert("recently-created", { createdAt: new Date().toISOString() });
		await insert("archived", { archivedAt: "2026-01-01" });
		await insert("foreign", { organizationId: "other" });
		await insert("private", { tediId: "peer", visibility: "private" });
		await insert("own-private", { tediId: "self", visibility: "private" });
		expect((await read()).facts.map((f) => f.id)).toEqual(["old"]);
		expect((await read({ tediId: "self" })).facts.map((f) => f.id)).toEqual([
			"old",
			"own-private",
		]);
	});

	it("lists, corrects and forgets what was learned where the person can look", async () => {
		const { db, pg, engine, insert, read } = await setup();
		await engine.exec(`
			INSERT INTO tedis (id, organization_id, name, slug, scope, owner_user_id) VALUES
				('anas', 'orchard', 'Anas', 'anas', 'personal', 'ana');
			INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id) VALUES
				('anas-ws', 'orchard', 'Private', 'private', 'ana', 'user', 'ana');
		`);
		await insert("team");
		const from = (id: string, sourceSessionId: string | null, more = {}) =>
			insert(id, {
				tediId: "self",
				visibility: "workspace",
				sourceSessionId,
				...more,
			});
		await from("chat", "workspace:anas-ws", {
			sourceHash: "words",
			sourceSessionId: "workspace:anas-ws",
			metadata: { memoryAdapterRevisions: [{ value: "Full text chat" }] },
		});
		// Index entries and replaced versions hold the same words.
		await from("mention", "workspace:anas-ws", {
			source: "entity://tool/1",
			content: "Mentioned here:\n- Full text chat",
		});
		await from("others-mention", "workspace:other-ws", {
			source: "entity://tool/2",
			content: "Mentioned here:\n- Full text chat",
		});
		await from("replaced", "workspace:anas-ws", {
			content: "Earlier words",
			validTo: "2026-01-01T00:00:00.000Z",
		});
		await pg.insert(memoryEdges).values({
			id: "replaces",
			sourceFactId: "chat",
			targetFactId: "replaced",
			relationType: "supersedes",
		});
		await from("unknown-chat", "run-1");
		await from("task", "work:1", { visibility: "private" });
		await from("unknown", null, { visibility: "private" });
		await from("own-tedi", null, { visibility: "private", tediId: "anas" });
		const list = async (userId: string) =>
			(
				await read({ view: "observations", reader: { userIds: [userId] } })
			).facts
				.map((fact) => fact.id)
				.sort();
		expect(await list("ana")).toEqual(["chat", "own-tedi", "task", "team"]);
		expect(await list("ben")).toEqual(["task", "team"]);

		const mine = async (userId: string) =>
			(
				await read({
					view: "observations",
					reader: { userIds: [userId] },
					mine: true,
				})
			).facts
				.map((fact) => fact.id)
				.sort();
		expect(await mine("ana")).toEqual(["chat", "own-tedi"]);
		expect(await mine("ben")).toEqual([]);

		const scope = { organizationId: "orchard" };
		const get = (id: string, userId: string) =>
			getFactForPerson(db, scope, id, { userIds: [userId] });
		expect((await get("chat", "ana"))?.own).toBe(true);
		expect((await get("own-tedi", "ana"))?.own).toBe(true);
		expect((await get("team", "ana"))?.own).toBe(false);
		expect((await get("task", "ana"))?.own).toBe(false);
		expect(await get("chat", "ben")).toBeUndefined();

		expect(await forgetFact(db, (await get("chat", "ana"))!.fact, "ana")).toBe(
			true,
		);
		expect(await list("ana")).toEqual(["own-tedi", "task", "team"]);
		expect(
			(await read({ view: "stale", reader: { userIds: ["ana"] } })).facts.map(
				(fact) => fact.id,
			),
		).not.toContain("chat");
		const [row] = await pg
			.select()
			.from(memoryFacts)
			.where(eq(memoryFacts.id, "chat"));
		expect(JSON.stringify(row)).not.toContain("Full text chat");
		const left = (await pg.select().from(memoryFacts))
			.filter((fact) => /Full text chat|Earlier words/.test(fact.content))
			.map((fact) => fact.id);
		expect(left).toEqual(["others-mention"]);
		// The same sentence finds this row and is not saved again.
		expect(
			(
				await findFactBySourceHash(db, scope, "words", {
					tediId: "self",
					memoryScope: "tedi",
					visibility: "workspace",
					sourceSessionId: "workspace:anas-ws",
				})
			)?.id,
		).toBe("chat");
	});

	it("lists each source once for contradiction edges and hides private targets", async () => {
		const { pg, insert, read } = await setup();
		for (const id of ["source", "target-a", "target-b", "hidden-source"])
			await insert(id);
		await insert("private-target", { visibility: "private", tediId: "peer" });
		await pg.insert(memoryEdges).values([
			{
				id: "edge-a",
				sourceFactId: "source",
				targetFactId: "target-a",
				relationType: "contradicts",
			},
			{
				id: "edge-b",
				sourceFactId: "source",
				targetFactId: "target-b",
				relationType: "contradicts",
			},
			{
				id: "edge-private",
				sourceFactId: "hidden-source",
				targetFactId: "private-target",
				relationType: "contradicts",
			},
		]);
		expect(
			(await read({ view: "contradictions" })).facts.map((f) => f.id),
		).toEqual(["source"]);
	});

	it("shows current accessible facts, including ones without consolidation metadata", async () => {
		const { insert, read } = await setup();
		const content = "Long observation evidence ".repeat(150);
		await insert("current", {
			content,
			source: "consolidation://observation",
			metadata: { consolidation: { isHistory: false } },
		});
		await insert("history", {
			source: "consolidation://observation",
			metadata: { consolidation: { isHistory: true } },
		});
		await insert("learned");
		await insert("expired", { validTo: "2026-01-01" });
		await insert("private", { visibility: "private", tediId: "peer" });
		await insert("gap", { factType: "gap" });
		const facts = (await read({ view: "observations" })).facts;
		expect(facts.map((f) => f.id)).toEqual(["current", "learned"]);
		expect(facts[0]?.content).toBe(content);
		expect((await read({ view: "gaps" })).facts.map((f) => f.id)).toEqual([
			"gap",
		]);
		expect(
			(
				await read({ view: "observations", factId: "learned", limit: 1 })
			).facts.map((f) => f.id),
		).toEqual(["learned"]);
		expect(
			(await read({ view: "observations", factId: "private" })).facts,
		).toEqual([]);
		expect(
			(await read({ view: "observations", factId: "expired" })).facts,
		).toEqual([]);
	});

	it("leaves out rules no one approved from every view", async () => {
		const { db, pg, insert, read } = await setup();
		const waiting = {
			topicKey: "learning-feed:lesson:reports",
			reviewStatus: "pending" as const,
			memoryScope: "org" as const,
			metadata: {
				memoryAdapterRevisions: [
					{ revision: 1, writtenAt: "2026-10-01T00:00:00.000Z" },
				],
			},
		};
		await insert("waiting", waiting);
		await insert("waiting-gap", { ...waiting, factType: "gap" });
		await insert("approved", { ...waiting, reviewStatus: "confirmed" });
		await insert("doubted");
		await insert("deleted", { content: "", summary: null });
		await insert("names", { source: "entity://lantern" });
		await pg.insert(memoryEdges).values(
			[
				["waiting", "approved"],
				["doubted", "waiting"],
			].map(([sourceFactId, targetFactId]) => ({
				id: `${sourceFactId}-${targetFactId}`,
				sourceFactId: sourceFactId!,
				targetFactId: targetFactId!,
				relationType: "contradicts" as const,
				strength: 1,
			})),
		);
		const ids = async (patch: Parameters<typeof read>[0]) =>
			(await read(patch)).facts.map((fact) => fact.id);
		expect(await ids({ view: "observations" })).toEqual([
			"approved",
			"doubted",
		]);
		expect(await ids({ view: "observations", factId: "waiting" })).toEqual([]);
		expect(await ids({ view: "stale" })).toEqual(["approved", "doubted"]);
		expect(await ids({ view: "contradictions" })).toEqual([]);
		expect(await ids({ view: "gaps" })).toEqual([]);
		const organization = { organizationId: "orchard" };
		expect(await listGaps(db, organization)).toEqual([]);
		expect(
			(await listRecentOrganizationMemoryRevisions(db, organization, 10)).map(
				(row) => row.factId,
			),
		).toEqual(["approved"]);
		const findings = await getMemoryHealthFindings(db, organization, {
			userIds: [],
		});
		const health = JSON.stringify(findings);
		expect(health).not.toContain('"deleted"');
		expect(health).not.toContain('"names"');
		expect(health).toContain("Full text approved");
		expect(health).not.toContain("Full text waiting");
	});
});
