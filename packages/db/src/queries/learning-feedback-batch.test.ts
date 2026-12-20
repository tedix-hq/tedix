import { createMigratedPostgres } from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	listLearningOwnersForReflection,
	listOwnerLearningInteractionsPage,
	recordLearningInteractionsBatch,
} from "./learning-interactions";

async function makeDb() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'org-1', 'org-1');`,
	);
	return db;
}

function row(n: number, over: { scopeId?: string; issueKey?: string } = {}) {
	return {
		organizationId: "org-1",
		actorType: "user" as const,
		actorId: "user-1",
		clientEventId: `agent-session-import:${n}`,
		eventKind: "answered" as const,
		scopeKind: "personal" as const,
		scopeId: over.scopeId ?? "user-1",
		issueKey: over.issueKey ?? `decision:acme:codex:t${n % 3}`,
		surface: "agent_session_import",
		metadata: { answer: `reply ${n}` },
		occurredAt: `2025-01-${String((n % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
	};
}

describe("recordLearningInteractionsBatch", () => {
	it("writes many rows under the bound-parameter ceiling and is idempotent", async () => {
		const db = await makeDb();
		const rows = Array.from({ length: 25 }, (_, n) => row(n));
		expect(await recordLearningInteractionsBatch(db, rows)).toEqual({
			recorded: 25,
		});
		expect(
			await recordLearningInteractionsBatch(db, [...rows, row(99)]),
		).toEqual({ recorded: 1 });
	});
});

describe("whole-history reads", () => {
	it("summarizes each person and pages their events newest first", async () => {
		const db = await makeDb();
		await recordLearningInteractionsBatch(db, [
			...Array.from({ length: 7 }, (_, n) => row(n)),
			row(50, { scopeId: "user-2" }),
		]);
		expect(
			await listLearningOwnersForReflection(db, {
				organizationId: "org-1",
				surfaces: ["agent_session_import"],
				limit: 10,
			}),
		).toEqual([
			{ ownerUserId: "user-2", events: 1, newestAt: row(50).occurredAt },
			{ ownerUserId: "user-1", events: 7, newestAt: row(6).occurredAt },
		]);
		const seen: string[] = [];
		let before: { occurredAt: string; id: string } | null = null;
		for (;;) {
			const page = await listOwnerLearningInteractionsPage(db, {
				organizationId: "org-1",
				ownerUserId: "user-1",
				surfaces: ["agent_session_import"],
				before,
				limit: 3,
			});
			seen.push(...page.map((e) => e.clientEventId));
			if (page.length < 3) break;
			const last = page.at(-1)!;
			before = { occurredAt: last.occurredAt, id: last.id };
		}
		expect(seen).toEqual(
			[6, 5, 4, 3, 2, 1, 0].map((n) => `agent-session-import:${n}`),
		);
	});
});
