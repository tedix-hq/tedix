import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	workResourceRequirements,
	workBudgetEnvelopes,
} from "../schema/work-factory";
import { workItemComments, workItemRelations } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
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

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug)
		SELECT id,id,id FROM unnest(ARRAY['org','other','org-a','org-b','org-c','org-d','org-e']) AS id;
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES
			('p1','org','P1','First','${OLD}'), ('p2','org','P2','Second','${OLD}'),
			('foreign-p1','other','P1','Foreign','${OLD}');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES
			('worker','org','Worker','worker','active');
		INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES ('pool','org','runner','capacity',1,'${OLD}');
	`);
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
		engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,work_kind,project_id,created_at,accepted_at,work_class,purpose_exception_expires_at,admission_spec_revision) VALUES($1,$2,$3,$4,'coding',$5,$6,$7,'maintenance','2026-08-21T12:00:00.000Z','test')",
			[
				id,
				options.org ?? "org",
				options.title ?? id,
				options.disposition ?? "accepted",
				options.projectId ?? null,
				options.createdAt ?? NOW,
				options.disposition === "proposed" ? null : (options.createdAt ?? NOW),
			],
		);
	const seedAttempt = async (workItemId: string, expiresAt: string) => {
		const admissionId = `admission-${workItemId}`;
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ($1,'org',$2,1,'test','tedi','worker','admitted',$3,$4,$3)`,
			[admissionId, workItemId, OLD, expiresAt],
		);
		await engine.query(
			`INSERT INTO work_attempts
				(id,admission_id,work_item_id,org_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ($1,$2,$3,'org','tedi','worker',1,$4,$4,$5)`,
			[`attempt-${workItemId}`, admissionId, workItemId, OLD, expiresAt],
		);
	};
	return { db, engine, seed, seedAttempt };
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
		const { db, seed } = await fixture();
		for (const org of ["org-c", "org-a", "org-b", "org-d"])
			await seed(`w-${org}`, { org });
		await seed("done", { org: "org-e", disposition: "completed" });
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
		const { engine, db, seed } = await fixture();
		const project = { projectId: "p1" };
		const old = { ...project, createdAt: OLD };
		await seed("ready", old);
		await seed("blocked", {
			...project,
			createdAt: "2026-07-02T00:00:00.000Z",
		});
		await seed("blocker", project);
		await seed("proposed", { ...old, disposition: "proposed" });
		await seed("other-project", { ...old, projectId: "p2" });
		await seed("foreign", { ...old, org: "other", projectId: "foreign-p1" });
		await engine.query(
			"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,metadata,created_at) VALUES('r','org','blocker','blocked','blocks','{}',$1)",
			[NOW],
		);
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

	it("derives batched readiness without changing gates or tenant scope", async () => {
		const { db, seed, seedAttempt } = await fixture();
		const ids = Array.from({ length: 43 }, (_, index) => `idle-${index}`);
		for (const id of ids) await seed(id, { createdAt: OLD });
		await seed("foreign", { org: "other", createdAt: OLD });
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
		await seedAttempt(ids[42]!, LIVE_EXPIRY);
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
		const { db, seed, seedAttempt } = await fixture();
		await seed("expired");
		await seed("live");
		await seedAttempt("expired", "2026-08-01T00:00:00.000Z");
		await seedAttempt("live", LIVE_EXPIRY);
		expect(
			(await findExpiredAttempts(db, { orgId: "org", now: NOW })).findings,
		).toMatchObject([{ workItemId: "expired", attemptId: "attempt-expired" }]);
	});

	it("previews duplicate repairs without writes and applies them idempotently", async () => {
		const { db, seed } = await fixture();
		await seed("a", { title: "Same" });
		await seed("b", { title: "same" });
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
		const { db, seed } = await fixture();
		await seed("idle-a", { createdAt: OLD });
		await seed("idle-b", { createdAt: OLD });
		const outcome = await runWorkGraphSteward(db, {
			orgId: "org",
			now: NOW,
			apply: false,
			limit: 1,
		});
		expect(outcome.report.idleAccepted).toHaveLength(1);
		expect(outcome.report.truncated.idleAccepted).toBe(true);
	});

	it("reports legacy D1 orphan project references as coherence defects", async () => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		onTestFinished(() => sqlite.close());
		sqlite.exec(`INSERT INTO work_items(id,org_id,title,disposition,work_kind,project_id,created_at,accepted_at,work_class,purpose_exception_expires_at,admission_spec_revision)
			VALUES('work','org','work','accepted','coding','missing','${NOW}','${NOW}','maintenance','2026-08-21T12:00:00.000Z','test')`);
		const db = createDbClient(createD1Facade(sqlite));
		expect(
			(await getWorkGraphHealth(db, { orgId: "org", now: NOW })).naming,
		).toMatchObject([{ workItemId: "work", issue: "orphan_project" }]);
	});

	it("rejects an orphan project on migrated Postgres", async () => {
		const { seed } = await fixture();
		await expect(seed("work", { projectId: "missing" })).rejects.toMatchObject({
			code: "23503",
		});
	});
});
