import { sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createDbQueryClient } from "../query-client";
import { routingDecisions } from "../schema/routing-mode";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import type { DbQueryClient } from "../query-client";
import {
	listRoutingCalibrationOrganizations,
	listRoutingCalibrationPickPage,
} from "./routing-calibration";

const WINDOW = {
	since: "2026-10-01T00:00:00.000Z",
	until: "2026-10-31T00:00:00.000Z",
};

async function sqliteDb() {
	const sqlite = createMigratedSqlite();
	return createDbQueryClient(createD1Facade(sqlite));
}

async function postgresDb() {
	const pg = await createMigratedPostgres();
	onTestFinished(pg.close);
	return pg.db as unknown as DbQueryClient;
}

function decision(
	id: string,
	createdAt: string,
	scoring: Record<string, unknown> | null,
	organizationId = "org-a",
) {
	return {
		id,
		organizationId,
		mode: "adaptive" as const,
		modeSource: "default" as const,
		status: "ok" as const,
		offered: ["k0", "k1"],
		model: "clef",
		latencyMs: 1,
		detail: (scoring && { scoring }) as never,
		createdAt,
	};
}

const noisy = {
	key: "k0",
	tool: "claude",
	model: "opus",
	effort: null,
	expectedSuccess: 0.9,
	allowance: { summary: "x".repeat(40) },
};
const chosen = {
	key: "k1",
	tool: "codex",
	model: "gpt-5",
	effort: "high",
	expectedSuccess: 0.7,
	uncalibratedSuccess: 0.5,
	calibrationOffset: 0.2,
	allowance: { summary: "y".repeat(40) },
};

describe.each([
	["D1", sqliteDb],
	["Postgres", postgresDb],
])("routing calibration picks on %s", (_store, open) => {
	// The page reads one field set of the chosen route instead of the whole
	// decision detail; a dialect mistake would drop every pick silently.
	it("pages an organization's picks with only the chosen route", async () => {
		const db = await open();
		await db.run(
			sql`INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'a'), ('org-b', 'B', 'b')`,
		);
		const tie = "2026-10-05T00:00:00.000Z";
		await db.insert(coreTable(db, routingDecisions)).values([
			decision("d1", tie, { chosen: "k1", choices: [noisy, chosen] }),
			decision("d2", tie, { chosen: "k0", choices: [noisy] }),
			decision("d3", "2026-10-06T00:00:00.000Z", {
				chosen: null,
				choices: [noisy],
			}),
			decision(
				"d4",
				"2026-10-07T00:00:00.000Z",
				{
					chosen: "k1",
					choices: [chosen],
				},
				"org-b",
			),
			decision("d5", "2026-09-01T00:00:00.000Z", {
				chosen: "k1",
				choices: [chosen],
			}),
		]);

		expect(
			(await listRoutingCalibrationOrganizations(db, WINDOW)).sort(),
		).toEqual(["org-a", "org-b"]);

		const first = await listRoutingCalibrationPickPage(db, {
			organizationId: "org-a",
			...WINDOW,
			limit: 1,
		});
		expect(first).toEqual([
			{
				id: "d1",
				createdAt: tie,
				choice: {
					key: "k1",
					tool: "codex",
					model: "gpt-5",
					effort: "high",
					expectedSuccess: 0.7,
					uncalibratedSuccess: 0.5,
					calibrationOffset: 0.2,
				},
			},
		]);
		const rest = await listRoutingCalibrationPickPage(db, {
			organizationId: "org-a",
			...WINDOW,
			after: { createdAt: tie, id: "d1" },
			limit: 10,
		});
		expect(rest).toEqual([
			{
				id: "d2",
				createdAt: tie,
				choice: {
					key: "k0",
					tool: "claude",
					model: "opus",
					effort: null,
					expectedSuccess: 0.9,
					uncalibratedSuccess: null,
					calibrationOffset: null,
				},
			},
			{ id: "d3", createdAt: "2026-10-06T00:00:00.000Z", choice: null },
		]);
	}, 120_000);
});
