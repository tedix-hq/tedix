import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import {
	learningInteractionEvents,
	learningImprovementProposals,
} from "@tedix/db/schema/learning-feedback";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { memoryFacts } from "@tedix/db/schema/memory-graph";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { callJev, JevRequestError } from "@tedix/workers-ai/jev";
import { expect, it, vi } from "vite-plus/test";
import {
	ledgerLessonNoveltyModel,
	recordLedgerLessonCandidates,
} from "./request-ledger-lessons";

const mocks = vi.hoisted(() => ({ judge: vi.fn() }));
vi.mock("./jev-judgment", () => ({ executeJevJudgment: mocks.judge }));
vi.mock("./jev-memory-policy", () => ({
	resolveMemoryJudgmentRoute: async () => ({
		mode: "enforce",
		model: "@cf/cloudflare/clef-flash",
		transport: "cloudflare",
		timeoutMs: 4000,
	}),
}));

it("compares paraphrases against approved lessons, memory and earlier personal proposals without leaking private sources", async () => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			learningInteractionEvents,
			learningImprovementProposals,
			memoryFacts,
		),
	);
	const db = createDbClient(createD1Facade(sqlite));
	const insert = sqlite.prepare(`INSERT INTO memory_facts
		(id,organization_id,content,fact_type,confidence,visibility,review_status,status,topic_key,metadata)
		VALUES (?,? ,?,'observation',0.9,?,'confirmed','active',?,?)`);
	insert.run(
		"approved",
		"org-example",
		"Send large content through the native uploader",
		"org",
		"learning-feed:upload",
		null,
	);
	insert.run(
		"memory",
		"org-example",
		"The inline transport caps body size",
		"shared",
		null,
		null,
	);
	insert.run("foreign", "org-elsewhere", "FOREIGN TENANT", "org", null, null);
	insert.run(
		"private",
		"org-example",
		"OTHER USER PRIVATE",
		"private",
		"learning-feed:private",
		JSON.stringify({ learningFeed: { ownerUserId: "other-user" } }),
	);
	const scope = {
		organizationId: "org-example",
		ownerUserId: "ada",
		repository: "example/app",
		harness: "codex",
		sessionKey: "session-a",
		sourceAt: "2026-10-16T10:00:00Z",
	};
	const lesson = {
		rule: "Inline content overflows → use native uploads. Why: the size limit.",
		failure: "Failed upload due to size limit",
		fix: "Native upload succeeded",
		failureEventId: "failure",
		fixEventId: "fix",
	};
	await recordLedgerLessonCandidates(db, [lesson], scope, async (prompt) => {
		expect(prompt).toContain("Send large content through the native uploader");
		expect(prompt).toContain("The inline transport caps body size");
		expect(prompt).not.toContain("FOREIGN TENANT");
		expect(prompt).not.toContain("OTHER USER PRIVATE");
		return '{"novel":[]}';
	});
	expect(
		sqlite
			.prepare("SELECT count(*) n FROM learning_improvement_proposals")
			.get(),
	).toEqual({ n: 0 });
	await expect(
		recordLedgerLessonCandidates(db, [lesson], scope, async () => null),
	).rejects.toThrow("semantic comparison unavailable");
	await recordLedgerLessonCandidates(
		db,
		[lesson],
		scope,
		async () => '{"novel":[0]}',
	);
	await recordLedgerLessonCandidates(
		db,
		[{ ...lesson, rule: "Use native transport when inline bodies overflow" }],
		scope,
		async (prompt) => {
			expect(JSON.parse(prompt).existing).toContain(lesson.rule);
			return '{"novel":[]}';
		},
	);
	expect(
		sqlite
			.prepare("SELECT count(*) n FROM learning_improvement_proposals")
			.get(),
	).toEqual({ n: 1 });
});

it("sends lesson dedup a request callJev accepts even when stored memory exceeds its context budget", async () => {
	const admitted = new Error("reached admission");
	const client = (transport: string) => ({
		env: {
			JEV_TRANSPORT: transport,
			CF_WORKERS_AI_TOKEN: "token",
			AI_GATEWAY_ACCOUNT_ID: "account",
			AI_GATEWAY_LLM_ID: "gateway",
		},
		authorize: async () => {
			throw admitted;
		},
	});
	mocks.judge.mockImplementation(async (request) =>
		callJev(client(request.transport), request),
	);
	const existing = Array.from(
		{ length: 400 },
		(_, index) => `Stored memory ${index}: ${"unrelated detail ".repeat(8)}`,
	);
	existing.push("Native uploads avoid inline overflow");
	const novelty = ledgerLessonNoveltyModel({} as never, {
		db: {} as never,
		organizationId: "org-example",
		ownerUserId: "ada",
	});
	const prompt = JSON.stringify({
		existing,
		candidates: [{ index: 0, rule: "Inline overflow → use native uploads" }],
	});
	await expect(novelty(prompt)).rejects.toBe(admitted);
	const sent = JSON.parse(mocks.judge.mock.calls[0]![0].state.input);
	expect(sent.existing).toContain("Native uploads avoid inline overflow");
	expect(sent.existing.length).toBeLessThan(existing.length);
	await expect(
		callJev(client("cloudflare"), {
			...mocks.judge.mock.calls[0]![0],
			state: { input: prompt },
		}),
	).rejects.toMatchObject({
		constructor: JevRequestError,
		code: "context_budget_exceeded",
	});
});
