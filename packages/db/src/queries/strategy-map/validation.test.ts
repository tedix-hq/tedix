import { createMigratedPostgres } from "../../test/test-postgres";
import { expect, it, vi, onTestFinished } from "vite-plus/test";
import { tediRationaleRecords } from "../../schema-pg/core";
import { getStrategyMapValidation } from "./validation";

it("pairs decision creation with next-day completion and leaves missing signals insufficient", async () => {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	const access = { orgId: "example-org", tediId: "example-tedi" };
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('example-org', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('example-tedi', 'example-org', 'Example', 'example');
	`);
	const linkedDays = [
		true,
		false,
		true,
		true,
		false,
		false,
		true,
		false,
		false,
		true,
		true,
		true,
		false,
		true,
		false,
		false,
	];
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-01-17T12:00:00Z"));
	try {
		for (const [index, linked] of linkedDays.entries()) {
			await pg.insert(tediRationaleRecords).values({
				...access,
				id: `decision-${index}`,
				action: "Review plan",
				rationale: "Checked the proposal",
				runId: linked ? `run-${index}` : null,
				createdAt: new Date(Date.UTC(2026, 0, index + 1, 23)).toISOString(),
				completedAt: new Date(Date.UTC(2026, 0, index + 2, 1)).toISOString(),
				outcomeStatus: linked ? "success" : "unverified",
			});
		}

		const validation = await getStrategyMapValidation(db, access, {
			windowDays: 17,
			maxLagDays: 2,
		});

		expect(validation.hypotheses).toContainEqual(
			expect.objectContaining({
				key: "linked_episodes_to_completion_quality",
				bestLag: 1,
				correlation: 1,
				n: linkedDays.length,
				verdict: "supported",
			}),
		);
		expect(validation.summary).toEqual({
			supported: 1,
			unsupported: 0,
			insufficientData: 2,
		});
	} finally {
		vi.useRealTimers();
	}
});
