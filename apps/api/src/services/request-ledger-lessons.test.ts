import { callJev, JevRequestError } from "@tedix/workers-ai/jev";
import { expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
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
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-example", "org-elsewhere");
	const insert = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO memory_facts
		(id,organization_id,content,fact_type,confidence,visibility,review_status,status,topic_key,metadata)
		VALUES ($1,$2,$3,'observation',0.9,$4,'confirmed','active',$5,$6)`,
			params,
		);
	await insert(
		"approved",
		"org-example",
		"Send large content through the native uploader",
		"org",
		"learning-feed:upload",
		null,
	);
	await insert(
		"memory",
		"org-example",
		"The inline transport caps body size",
		"shared",
		null,
		null,
	);
	await insert("foreign", "org-elsewhere", "FOREIGN TENANT", "org", null, null);
	await insert(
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
		(
			await engine.query(
				"SELECT count(*)::int n FROM learning_improvement_proposals",
			)
		).rows[0],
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
		(
			await engine.query(
				"SELECT count(*)::int n FROM learning_improvement_proposals",
			)
		).rows[0],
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
