import { describe, expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { importAgentSessionDecisions } from "./agent-session-decision-import";

describe("historic session imports against migrated PostgreSQL", () => {
	it("records a new member's decisions once and preserves their personal scope on repeat import", async () => {
		const { db, engine } = await migratedCoreFixture();
		await engine.exec(
			"INSERT INTO organizations (id, name, slug) VALUES ('org-acme', 'Acme', 'acme')",
		);
		const input = {
			organizationId: "org-acme",
			userId: "member-grace",
			decisions: (["claude-code", "codex", "opencode"] as const).flatMap(
				(harness) =>
					["turn-1", "turn-2"].map((turnId) => ({
						harness,
						sessionId: `fictional-${harness}-session`,
						turnId,
						repository: "acme-app",
						topic: "preferences",
						occurredAt: "2026-03-01T10:00:00.000Z",
						agentMessage: "Should I use technical language?",
						reply: "Keep the explanation in plain English.",
					})),
			),
		};
		expect(await importAgentSessionDecisions(db, input)).toEqual({
			received: 6,
			recorded: 6,
			duplicates: 0,
		});
		const stored = async () =>
			(
				await engine.query(
					"SELECT * FROM learning_interaction_events ORDER BY id",
				)
			).rows;
		const first = await stored();
		expect(await importAgentSessionDecisions(db, input)).toEqual({
			received: 6,
			recorded: 0,
			duplicates: 6,
		});
		expect(await stored()).toEqual(first);
		expect(first).toHaveLength(6);
		for (const row of first)
			expect(row).toMatchObject({
				organization_id: "org-acme",
				actor_id: "member-grace",
				scope_kind: "personal",
				scope_id: "member-grace",
			});
	});
});
