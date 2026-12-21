import { eq, inArray, like } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { platformCronCheckpoints } from "../schema/platform-cron-executions";
import { tediRationaleRecords } from "../schema/rationale-records";
import { createMigratedStore } from "../test/migrated-stores";
import {
	type GraphProjectionManagedCountAttempt,
	clearGraphProjectionManagedCountAttempt,
	getGraphProjectionCanonicalManagedCounts,
	getGraphProjectionCanonicalSample,
	getGraphProjectionManagedCountAttempt,
	recordGraphProjectionManagedCountAttempt,
} from "./graph-projection-health";

describe.each(["d1", "postgres"] as const)(
	"exact projection inventory on %s",
	(store) => {
		it("keeps each organization's decision counts current after inserts and deletes", async () => {
			const { close, db, engine, sqlite } = await createMigratedStore(store);
			onTestFinished(close);
			const seed = `
				INSERT INTO organizations (id, name, slug) VALUES
					('org-example', 'Example', 'example'), ('org-other', 'Other', 'other');
				INSERT INTO tedis (id, organization_id, name, slug) VALUES
					('tedi-example', 'org-example', 'Example', 'example'),
					('tedi-other', 'org-other', 'Other', 'other');
			`;
			if (engine) await engine.exec(seed);
			else sqlite.exec(seed);
			const records = coreTable(db, tediRationaleRecords);
			const decisions = async (orgId: string) => {
				const counts = await getGraphProjectionCanonicalManagedCounts(
					db,
					orgId,
				);
				// Outcome, owner and completion are one per decision.
				expect(counts.decisionOutcomes).toBe(counts.decisions);
				expect(counts.decisionOwners).toBe(counts.decisions);
				expect(counts.decisionCompletions).toBe(counts.decisions);
				return counts.decisions;
			};
			expect(await decisions("org-example")).toBe(0);
			for (const [tenant, length] of [
				["example", 7],
				["other", 3],
			] as const) {
				await db.insert(records).values(
					Array.from({ length }, (_, i) => ({
						id: `${tenant}-${i}`,
						orgId: `org-${tenant}`,
						tediId: `tedi-${tenant}`,
						action: "action",
						rationale: "why",
						createdAt: "2026-11-16",
					})),
				);
			}
			expect(await decisions("org-example")).toBe(7);
			expect(await decisions("org-other")).toBe(3);
			await db
				.update(records)
				.set({ outcome: "done" })
				.where(eq(records.id, "example-1"));
			await db
				.delete(records)
				.where(inArray(records.id, ["example-0", "other-0"]));
			expect(await decisions("org-example")).toBe(6);
			expect(await decisions("org-other")).toBe(2);
			expect(await decisions("org-none")).toBe(0);
		});

		it("keeps one organization's last uncertified inventory until it is cleared", async () => {
			const { close, db } = await createMigratedStore(store);
			onTestFinished(close);
			const checkpoints = coreTable(db, platformCronCheckpoints);
			const counts = await getGraphProjectionCanonicalManagedCounts(
				db,
				"org-example",
			);
			const attempt: GraphProjectionManagedCountAttempt = {
				checkedAt: "2026-11-17T06:00:00.000Z",
				attempts: 1,
				canonical: { ...counts, facts: 12 },
				projected: { ...counts, facts: 11 },
				compared: true,
			};
			expect(
				await getGraphProjectionManagedCountAttempt(db, "org-example"),
			).toBeNull();
			await recordGraphProjectionManagedCountAttempt(
				db,
				"org-example",
				attempt,
			);
			await recordGraphProjectionManagedCountAttempt(db, "org-example", {
				...attempt,
				attempts: 2,
			});
			await recordGraphProjectionManagedCountAttempt(db, "org-other", {
				...attempt,
				compared: false,
			});
			expect(
				await getGraphProjectionManagedCountAttempt(db, "org-example"),
			).toEqual({ ...attempt, attempts: 2 });
			expect(
				await getGraphProjectionManagedCountAttempt(db, "org-other"),
			).toEqual({ ...attempt, compared: false });
			await clearGraphProjectionManagedCountAttempt(db, "org-example");
			expect(
				await getGraphProjectionManagedCountAttempt(db, "org-example"),
			).toBeNull();
			expect(
				await getGraphProjectionManagedCountAttempt(db, "org-other"),
			).not.toBeNull();

			// A value that cannot be read back whole counts as nothing stored.
			for (const through of [
				"not json",
				"null",
				JSON.stringify({ ...attempt, canonical: { facts: 1 } }),
				JSON.stringify({ ...attempt, attempts: "2" }),
			]) {
				await db
					.update(checkpoints)
					.set({ through })
					.where(like(checkpoints.scheduleId, "%org-other"));
				expect(
					await getGraphProjectionManagedCountAttempt(db, "org-other"),
				).toBeNull();
			}
		});
	},
);

describe("current fact sample", () => {
	it.each(["d1", "postgres"] as const)(
		"preserves tenant scope, ordering and creation-time fallback on %s",
		async (store) => {
			const { close, db, engine, sqlite } = await createMigratedStore(store);
			onTestFinished(close);
			const seed = `
				INSERT INTO organizations (id, name, slug) VALUES
					('org-example', 'Example', 'example'), ('org-other', 'Other', 'other');
				INSERT INTO memory_facts
					(id, organization_id, content, fact_type, updated_at, created_at, archived_at, valid_to)
				VALUES
					('a', 'org-example', 'fact', 'technical', '2026-11-18', '2026-11-17', NULL, NULL),
					('b', 'org-example', 'fact', 'technical', '2026-11-18', '2026-11-17', NULL, NULL),
					('c', 'org-example', 'fact', 'technical', '2026-11-18', '2026-11-18', NULL, NULL),
					('updated-without-created', 'org-example', 'fact', 'technical', '2026-11-18', NULL, NULL, NULL),
					('legacy', 'org-example', 'fact', 'technical', NULL, '2026-11-19', NULL, NULL),
					('z-legacy', 'org-example', 'fact', 'technical', NULL, '2026-11-16', NULL, NULL),
					('undated', 'org-example', 'fact', 'technical', NULL, NULL, NULL, NULL),
					('archived', 'org-example', 'fact', 'technical', '2026-11-20', '2026-11-20', '2026-11-21', NULL),
					('ended', 'org-example', 'fact', 'technical', '2026-11-20', '2026-11-20', NULL, '2026-11-21'),
					('foreign', 'org-other', 'fact', 'technical', '2026-11-20', '2026-11-20', NULL, NULL);
			`;
			if (engine) await engine.exec(seed);
			else sqlite.exec(seed);

			const expected = [
				{ id: "c", canonicalUpdatedAt: "2026-11-18" },
				{ id: "b", canonicalUpdatedAt: "2026-11-18" },
				{ id: "a", canonicalUpdatedAt: "2026-11-18" },
				{ id: "updated-without-created", canonicalUpdatedAt: "2026-11-18" },
				{ id: "legacy", canonicalUpdatedAt: "2026-11-19" },
				{ id: "z-legacy", canonicalUpdatedAt: "2026-11-16" },
				{ id: "undated", canonicalUpdatedAt: null },
			];
			await expect(
				getGraphProjectionCanonicalSample(db, "org-example", 3),
			).resolves.toEqual(expected.slice(0, 3));
			await expect(
				getGraphProjectionCanonicalSample(db, "org-example", 10),
			).resolves.toEqual(expected);

			const bulk = `
				WITH RECURSIVE numbers(n) AS (
					SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 1000
				)
				INSERT INTO memory_facts
					(id, organization_id, content, fact_type, updated_at, created_at)
				SELECT 'old-' || n, 'org-example', 'fact', 'technical', '2026-01-01', '2026-01-01'
				FROM numbers;
			`;
			if (engine) await engine.exec(bulk);
			else sqlite.exec(bulk);
			await expect(
				getGraphProjectionCanonicalSample(db, "org-example", 2000),
			).resolves.toHaveLength(100);
		},
	);
});
