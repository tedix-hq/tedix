import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	workResourceRequirements,
	workBudgetEnvelopes,
} from "../schema/work-factory";
import { workItemComments, workItemRelations } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { findExpiredAttempts, getWorkGraphHealth } from "./work-graph-health";
import {
	listOrgIdsWithOpenWorkItems,
	runWorkGraphSteward,
} from "./work-graph-steward";
import { deriveWorkItemsReadiness } from "./work-items/readiness";
import { clusterDuplicateTitles } from "./work-title-similarity";

const NOW = "2026-08-20T12:00:00.000Z";
const OLD = "2026-07-01T00:00:00.000Z";
const LIVE_EXPIRY = "2026-08-21T00:00:00.000Z";

function fixture() {
	// Steward fixtures intentionally include orphan references for detection.
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed Attempts directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const seed = (
		id: string,
		options: {
			title?: string;
			org?: string;
			disposition?: string;
			projectId?: string;
			createdAt?: string;
		} = {},
	) =>
		sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,disposition,work_kind,project_id,created_at,accepted_at,work_class,purpose_exception_expires_at,admission_spec_revision) VALUES(?,?,?,?,'coding',?,?,?,'maintenance','2026-08-21T12:00:00.000Z','test')",
			)
			.run(
				id,
				options.org ?? "org",
				options.title ?? id,
				options.disposition ?? "accepted",
				options.projectId ?? null,
				options.createdAt ?? NOW,
				options.disposition === "proposed" ? null : (options.createdAt ?? NOW),
			);
	const seedAttempt = (workItemId: string, expiresAt: string) =>
		sqlite
			.prepare(
				"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES(?,?,'org','tedi','worker','running',1,?,?,?)",
			)
			.run(`attempt-${workItemId}`, workItemId, OLD, OLD, expiresAt);
	return {
		sqlite,
		db: createDbClient(createD1Facade(sqlite)),
		seed,
		seedAttempt,
	};
}

describe("work graph steward canonical detectors", () => {
	it("clusters normalized exact and near title matches only within the project", () => {
		const base = {
			workKind: "coding" as const,
			disposition: "accepted" as const,
			parentWorkItemId: null,
			createdAt: OLD,
			updatedAt: null,
		};
		const clusters = clusterDuplicateTitles(
			[
				{ ...base, id: "a", title: "Ship café", projectId: "p1" },
				{ ...base, id: "b", title: "  SHIP—CAFÉ!!  ", projectId: "p1" },
				{ ...base, id: "c", title: "Ship café now", projectId: "p1" },
				{ ...base, id: "d", title: "Ship café", projectId: "p2" },
				{ ...base, id: "e", title: "Ship inventory", projectId: "p1" },
			],
			0.65,
		);
		expect(clusters).toMatchObject([
			{ normalizedTitle: "ship café", workItemIds: ["a", "b", "c"] },
		]);
	});

	it("pages organizations with open Work in stable org-id order", async () => {
		const { db, seed } = fixture();
		for (const org of ["org-c", "org-a", "org-b", "org-d"])
			seed(`w-${org}`, { org });
		seed("done", { org: "org-e", disposition: "done" });
		expect(await listOrgIdsWithOpenWorkItems(db, { limit: 2 })).toEqual([
			"org-a",
			"org-b",
		]);
		expect(
			await listOrgIdsWithOpenWorkItems(db, { limit: 2, afterOrgId: "org-b" }),
		).toEqual(["org-c", "org-d"]);
		expect(
			await listOrgIdsWithOpenWorkItems(db, { afterOrgId: "org-d" }),
		).toEqual([]);
	});

	it("reports idle accepted Work and its readiness within the requested org and project", async () => {
		const { sqlite, db, seed } = fixture();
		const project = { projectId: "p1" };
		const old = { ...project, createdAt: OLD };
		seed("ready", old);
		seed("blocked", { ...project, createdAt: "2026-07-02T00:00:00.000Z" });
		seed("blocker", project);
		seed("proposed", { ...old, disposition: "proposed" });
		seed("other-project", { ...old, projectId: "p2" });
		seed("foreign", { ...old, org: "other" });
		sqlite
			.prepare(
				"INSERT INTO work_item_relations VALUES('r','org','blocker','blocked','blocks','{}',?)",
			)
			.run(NOW);
		const report = await getWorkGraphHealth(db, {
			orgId: "org",
			...project,
			now: NOW,
			idleThresholdDays: 14,
		});
		expect(report.scannedCount).toBe(4);
		expect(report.idleAccepted).toMatchObject([
			{ workItemId: "ready", readiness: "ready" },
			{ workItemId: "blocked", readiness: "dependencies_blocked" },
		]);
	});

	it("derives batched readiness across bind-cap pages without changing gates or tenant scope", async () => {
		const { db, seed, seedAttempt } = fixture();
		const ids = Array.from({ length: 43 }, (_, index) => `idle-${index}`);
		for (const id of ids) seed(id, { createdAt: OLD });
		seed("foreign", { org: "other", createdAt: OLD });
		await db.insert(workResourceRequirements).values({
			orgId: "org",
			workItemId: ids[0]!,
			resourceKey: "runner",
			quantity: 1,
			createdAt: NOW,
			updatedAt: NOW,
		});
		const budget = { limitMicros: 100, reservationMicros: 1, createdAt: NOW };
		await db.insert(workBudgetEnvelopes).values([
			{
				...budget,
				id: "budget",
				orgId: "org",
				scopeType: "work_item",
				scopeId: ids[1]!,
			},
			{
				...budget,
				id: "foreign-budget",
				orgId: "other",
				scopeType: "organization",
				scopeId: "other",
			},
		]);
		seedAttempt(ids[42]!, LIVE_EXPIRY);
		const batched = await deriveWorkItemsReadiness(db, {
			orgId: "org",
			workItemIds: ids,
			derivedAt: NOW,
		});
		expect(batched.map((row) => row.state)).toEqual([
			"evaluation_required",
			"evaluation_required",
			...Array(40).fill("ready"),
			"already_running",
		]);
		await expect(
			deriveWorkItemsReadiness(db, {
				orgId: "org",
				workItemIds: ["foreign"],
				derivedAt: NOW,
			}),
		).rejects.toThrow();
	});

	it("reports expired ledger attempts while excluding live ones", async () => {
		const { db, seed, seedAttempt } = fixture();
		seed("expired");
		seed("live");
		seedAttempt("expired", "2026-08-01T00:00:00.000Z");
		seedAttempt("live", LIVE_EXPIRY);
		expect(
			(await findExpiredAttempts(db, { orgId: "org", now: NOW })).findings,
		).toMatchObject([{ workItemId: "expired", attemptId: "attempt-expired" }]);
	});

	it("previews duplicate repairs without writes and applies them idempotently", async () => {
		const { db, seed } = fixture();
		seed("a", { title: "Same" });
		seed("b", { title: "same" });
		const params = { orgId: "org", now: NOW };
		const readRepairs = async () => ({
			links: await db
				.select({
					from: workItemRelations.fromWorkItemId,
					to: workItemRelations.toWorkItemId,
					type: workItemRelations.relationType,
				})
				.from(workItemRelations),
			comments: await db
				.select({ workItemId: workItemComments.workItemId })
				.from(workItemComments),
		});
		const preview = await runWorkGraphSteward(db, params);
		expect(preview.report.duplicates).toMatchObject([
			{ canonicalWorkItemId: "a", duplicateWorkItemIds: ["b"] },
		]);
		expect(await readRepairs()).toEqual({ links: [], comments: [] });

		const expected = {
			links: [{ from: "b", to: "a", type: "duplicates" }],
			comments: [{ workItemId: "b" }],
		};
		await runWorkGraphSteward(db, { ...params, apply: true });
		expect(await readRepairs()).toEqual(expected);
		await runWorkGraphSteward(db, { ...params, apply: true });
		expect(await readRepairs()).toEqual(expected);
	});

	it("uses the action limit to bound expensive detector reads", async () => {
		const { db, seed } = fixture();
		seed("idle-a", { createdAt: OLD });
		seed("idle-b", { createdAt: OLD });
		const outcome = await runWorkGraphSteward(db, {
			orgId: "org",
			now: NOW,
			apply: false,
			limit: 1,
		});
		expect(outcome.report.idleAccepted).toHaveLength(1);
		expect(outcome.report.truncated.idleAccepted).toBe(true);
	});

	it("reports orphan project references as coherence defects", async () => {
		const { db, seed } = fixture();
		seed("work", { projectId: "missing" });
		expect(
			(await getWorkGraphHealth(db, { orgId: "org", now: NOW })).naming,
		).toMatchObject([{ workItemId: "work", issue: "orphan_project" }]);
	});
});
