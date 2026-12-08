import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterEach, expect, it } from "vite-plus/test";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	insertRoutingDecision,
	listRecentRoutingDecisions,
	listRoutingHistory,
	readRoutingModeScopes,
	upsertRoutingModeSetting,
} from "./routing-mode";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});

// Production reads routing settings from Postgres; a D1-only migration left
// routingMode.get failing with 42P01 (undefined table).
it("stores routing modes and Clef picks on the Postgres core store", async () => {
	const fixture = await createPGliteFacade();
	close = fixture.close;
	for (const migration of readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url),
		),
	}))
		for (const ddl of migration.sql) await fixture.engine.exec(ddl);
	await fixture.engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'a')",
	);
	const db = fixture.db;

	for (const mode of ["economy", "quality"] as const)
		await upsertRoutingModeSetting(db, {
			organizationId: "org-a",
			scope: "organization",
			scopeId: "org-a",
			mode,
			economySuccessFloor: 0.8,
			updatedBy: "user-a",
			now: "2026-11-30T12:00:00.000Z",
		});
	await upsertRoutingModeSetting(db, {
		organizationId: "org-a",
		scope: "project",
		scopeId: "project-a",
		mode: "economy",
		updatedBy: "user-a",
		now: "2026-11-30T12:01:00.000Z",
	});
	expect(
		(
			await readRoutingModeScopes(db, {
				organizationId: "org-a",
				projectId: "project-a",
			})
		)
			.map(({ scope, mode, economySuccessFloor }) => ({
				scope,
				mode,
				economySuccessFloor,
			}))
			.sort((a, b) => a.scope.localeCompare(b.scope)),
	).toEqual([
		{ scope: "organization", mode: "quality", economySuccessFloor: 0.8 },
		{ scope: "project", mode: "economy", economySuccessFloor: null },
	]);

	const detail = {
		selectedModel: "sample-model",
		effort: "high",
		chosenKey: "claude-code.0",
		afterAttemptId: null,
		scoring: null,
		probabilities: { "claude-code.0": 0.9 },
		jev: {
			called: true,
			shortlist: [
				{
					key: "claude-code.0",
					executor: "claude-code",
					model: "sample-model",
					effort: "high",
				},
			],
		},
		menu: [
			{
				executor: "claude-code",
				routes: [{ model: "sample-model", effort: "high" }],
			},
		],
	};
	const pick = {
		detail,
		organizationId: "org-a",
		workItemId: "item-a",
		workTitle: "Fix routing",
		mode: "quality",
		modeSource: "organization",
		status: "ok",
		executor: "claude-code",
		likelihood: 0.9,
		offered: ["claude-code", "codex"],
		model: "clef",
		latencyMs: 120,
		reason: "highest success",
		createdAt: "2026-11-30T12:02:00.000Z",
	} satisfies Omit<Parameters<typeof insertRoutingDecision>[1], "id">;
	await insertRoutingDecision(db, { ...pick, id: "pick-a" });
	expect(
		await listRecentRoutingDecisions(db, {
			organizationId: "org-a",
			limit: 20,
		}),
	).toMatchObject([
		{ id: "pick-a", offered: ["claude-code", "codex"], latencyMs: 120 },
	]);
	expect(
		(
			await fixture.engine.query(
				"SELECT jsonb_typeof(detail) AS kind FROM routing_decisions WHERE id = 'pick-a'",
			)
		).rows,
	).toEqual([{ kind: "object" }]);
	const page = await listRoutingHistory(db, {
		organizationId: "org-a",
		workItemId: "item-a",
		decider: "Clef",
		collapse: true,
		limit: 1,
	});
	expect(page).toMatchObject({
		data: [
			{
				id: "pick-a",
				decider: "Clef",
				repeatCount: 1,
				detail,
				decisionIds: ["pick-a"],
			},
		],
		nextCursor: null,
	});
	// A collapsed row names every decision it groups, so Attempts linked to
	// the older repeat stay visible.
	for (const id of ["repeat-a", "repeat-b"])
		await insertRoutingDecision(db, {
			...pick,
			id,
			workItemId: "item-b",
			workVersion: 1,
			fingerprint: "same",
		});
	const grouped = await listRoutingHistory(db, {
		organizationId: "org-a",
		workItemId: "item-b",
		collapse: true,
		limit: 5,
	});
	expect(grouped.data).toHaveLength(1);
	expect(grouped.data[0]).toMatchObject({ id: "repeat-b", repeatCount: 2 });
	expect(grouped.data[0]?.decisionIds.toSorted()).toEqual([
		"repeat-a",
		"repeat-b",
	]);
});
