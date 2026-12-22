import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { skillEntries, skillRuns } from "../schema/cognitive";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createMigratedStore } from "../test/migrated-stores";
import { listSkillRunsAwaitingReconcile } from "./skill-runs/reports";

const at = (minute: number) =>
	new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();

function run(
	id: string,
	minute: number,
	fields: Partial<typeof skillRuns.$inferInsert> = {},
): typeof skillRuns.$inferInsert {
	const organizationId = fields.organizationId ?? "org-example";
	return {
		id,
		organizationId,
		skillId: `skill-${organizationId}`,
		tediId: `tedi-${organizationId}`,
		workflowInstanceId: `wf-${id}`,
		runtimeEnvironment: "production",
		status: "running",
		startedAt: at(minute),
		...fields,
	};
}

async function seedRuns(db: DbClient) {
	const orgIds = ["org-example", "org-other"];
	const runs = coreTable(db, skillRuns);
	await db.batch([
		db
			.insert(coreTable(db, organizations))
			.values(orgIds.map((id) => ({ id, name: id, slug: id }))),
		db.insert(coreTable(db, tedis)).values(
			orgIds.map((organizationId) => {
				const id = `tedi-${organizationId}`;
				return { id, organizationId, name: id, slug: id };
			}),
		),
		db.insert(coreTable(db, skillEntries)).values(
			orgIds.map((organizationId) => {
				const id = `skill-${organizationId}`;
				return { id, organizationId, title: id, slug: id, content: "Steps" };
			}),
		),
		...[
			run("visited-later-start", 2, { lastReconciledAt: at(15) }),
			run("visited-earlier-start", 1, { lastReconciledAt: at(15) }),
			run("running", 3),
			run("queued", 4, { status: "queued", organizationId: "org-other" }),
			run("paused", 5, {
				status: "paused",
				error: "REVOKED_TOKEN_REFRESH_FAILED",
			}),
			run("restart-done", 6, {
				status: "completed",
				restartRequestedAt: at(14),
			}),
			run("restart-failed", 7, {
				status: "failed",
				error: "Step failed",
				restartRequestedAt: at(14),
				lastReconciledAt: at(16),
			}),
			run("admission-create", 8, {
				status: "failed",
				error: "WORKFLOW_ADMISSION_CREATE_FAILED: timeout",
				params: { n: 1 },
			}),
			run("admission-pending", 9, {
				status: "failed",
				error: "WORKFLOW_ADMISSION_PENDING: workflow",
			}),
			run("admission-lower", 10, {
				status: "failed",
				error: "workflow_admission_pending: x",
			}),
			run("staging-running", 1, { runtimeEnvironment: "staging" }),
			run("staging-queued", 2, {
				runtimeEnvironment: "staging",
				status: "queued",
			}),
			run("done", 0, { status: "completed" }),
			run("canceled", 0, { status: "canceled" }),
			run("failed", 0, { status: "failed", error: "Step failed" }),
			run("retired-running", 0, { workflowRetiredAt: at(12) }),
			run("retired-restart", 0, {
				status: "completed",
				restartRequestedAt: at(11),
				workflowRetiredAt: at(12),
			}),
			run("revoked-running", 0, { error: "REVOKED" }),
			run("revoked-reason", 0, {
				status: "queued",
				error: "REVOKED: by owner",
			}),
			run("revoked-restart", 0, {
				status: "completed",
				error: "REVOKED",
				restartRequestedAt: at(11),
			}),
		].map((row) => db.insert(runs).values(row)),
	]);
}

const productionOrder = [
	"running",
	"queued",
	"paused",
	"restart-done",
	"admission-create",
	"admission-pending",
	"admission-lower",
	"visited-earlier-start",
	"visited-later-start",
	"restart-failed",
];

for (const store of ["d1", "postgres"] as const)
	describe(`runs awaiting the reconciler on ${store}`, () => {
		it("returns eligible runs for the requested environment in reconciliation order", async ({
			onTestFinished,
		}) => {
			const { db, close } = await createMigratedStore(store);
			onTestFinished(close);
			await seedRuns(db);

			const all = await listSkillRunsAwaitingReconcile(db, "production", 50);
			expect(all.map((row) => row.id)).toEqual(productionOrder);
			const staging = await listSkillRunsAwaitingReconcile(db, "staging", 1);
			expect(staging.map((row) => row.id)).toEqual(["staging-running"]);
			expect(all.find((row) => row.id === "admission-create")).toMatchObject({
				organizationId: "org-example",
				skillId: "skill-org-example",
				tediId: "tedi-org-example",
				workflowInstanceId: "wf-admission-create",
				params: { n: 1 },
				status: "failed",
				error: "WORKFLOW_ADMISSION_CREATE_FAILED: timeout",
			});
		});

		it("moves a visited run to the back and removes a completed run", async ({
			onTestFinished,
		}) => {
			const { db, close } = await createMigratedStore(store);
			onTestFinished(close);
			await seedRuns(db);
			const runs = coreTable(db, skillRuns);
			const pendingIds = async () =>
				(await listSkillRunsAwaitingReconcile(db, "production", 50)).map(
					(row) => row.id,
				);

			await db
				.update(runs)
				.set({ lastReconciledAt: at(17) })
				.where(eq(runs.id, "running"));
			const rotated = [...productionOrder.slice(1), "running"];
			expect(await pendingIds()).toEqual(rotated);

			await db
				.update(runs)
				.set({ status: "completed" })
				.where(eq(runs.id, "queued"));
			expect(await pendingIds()).toEqual(rotated.slice(1));
		});
	});

it("returns the same eligible runs on SQLite without the pending index", async ({
	onTestFinished,
}) => {
	const { db, sqlite, close } = await createMigratedStore("d1");
	onTestFinished(close);
	if (!sqlite) throw new Error("Expected a SQLite fixture");
	await seedRuns(db);
	sqlite.exec("DROP INDEX idx_skill_runs_reconcile_pending");
	const rows = await listSkillRunsAwaitingReconcile(db, "production", 50);
	expect(rows.map((row) => row.id)).toEqual(productionOrder);
});
