import { expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedStore } from "../test/migrated-stores";
import {
	insertRoutingDecision,
	listRoutingHistory,
	readRoutingModeScopes,
	upsertRoutingModeSetting,
} from "./routing-mode";

// A D1-only migration previously left routingMode.get failing on Postgres.
it("persists routing settings and Clef decision history on migrated Postgres", async () => {
	const { db, close } = await createMigratedStore("postgres");
	try {
		const organizationId = "org-a";
		await db.insert(coreTable(db, organizations)).values({
			id: organizationId,
			name: "Example",
			slug: "example",
		});
		const now = "2026-11-30T12:00:00.000Z";
		for (const mode of ["economy", "quality"] as const) {
			await upsertRoutingModeSetting(db, {
				organizationId,
				scope: "organization",
				scopeId: organizationId,
				mode,
				economySuccessFloor: 0.8,
				updatedBy: "user-a",
				now,
			});
		}
		expect(await readRoutingModeScopes(db, { organizationId })).toMatchObject([
			{ scope: "organization", mode: "quality", economySuccessFloor: 0.8 },
		]);

		const workItemId = "item-a";
		const detail = {
			selectedModel: "sample-model",
			effort: "high",
			chosenKey: "claude-code.0",
			afterAttemptId: null,
			scoring: null,
			probabilities: null,
			menu: [],
		};
		for (const id of ["pick-a", "pick-b"]) {
			await insertRoutingDecision(db, {
				id,
				organizationId,
				workItemId,
				workVersion: 1,
				fingerprint: "same",
				workTitle: "Example",
				mode: "quality",
				modeSource: "organization",
				status: "ok",
				executor: "claude-code",
				offered: ["claude-code"],
				model: "clef",
				latencyMs: 120,
				reason: "highest success",
				createdAt: now,
				detail,
			});
		}
		const { data } = await listRoutingHistory(db, {
			organizationId,
			workItemId,
			decider: "Clef",
			collapse: true,
			limit: 5,
		});
		expect(data).toMatchObject([{ decider: "Clef", repeatCount: 2, detail }]);
		expect(data[0]?.decisionIds.toSorted()).toEqual(["pick-a", "pick-b"]);
	} finally {
		await close();
	}
}, 30_000);
