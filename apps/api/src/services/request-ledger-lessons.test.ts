import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import {
	learningInteractionEvents,
	learningImprovementProposals,
} from "@tedix/db/schema/learning-feedback";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { memoryFacts } from "@tedix/db/schema/memory-graph";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it } from "vite-plus/test";
import { recordLedgerLessonCandidates } from "./request-ledger-lessons";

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
