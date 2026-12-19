import { expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { tediRationaleRecords } from "../../schema/rationale-records";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getStrategyMapValidation } from "./validation";

it("pairs decision creation with next-day completion and leaves missing signals insufficient", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbQueryClient(createD1Facade(sqlite));
	const access = { orgId: "example-org", tediId: "example-tedi" };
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
			await db.insert(tediRationaleRecords).values({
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
		sqlite.close();
	}
});
