import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { getRepositoryObservation } from "./repository-observations";
import { overdueRepositoryObservations } from "./repository-observer-claims";
import { settleAgedRepositoryPushObservations } from "./repository-observer-settlement";

it("claims and settles only the scheduled organization's selected work without the observer indexes", async () => {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	try {
		sqlite.exec(`
			DROP INDEX idx_work_items_open_repository_observation_columns;
			DROP INDEX idx_work_items_deferred_repository_wake_columns;
		`);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const insert = sqlite.prepare(`
			INSERT INTO work_items (id, org_id, project_id, title, disposition, deadline,
				metadata, admission_spec_revision, created_at)
			VALUES (?, ?, 'project-example', 'Example', 'accepted', '2026-10-17T12:30:00Z',
				?, 'spec-example', '2026-10-17T12:00:00Z')
		`);
		const add = (
			id: string,
			kind: "ship_red" | "push",
			org = "org-example",
			metadata = {},
		) =>
			insert.run(
				id,
				org,
				JSON.stringify({
					repositoryObserver: 1,
					event: { kind, repository: "example/app", branch: "main", sha: id },
					...metadata,
				}),
			);
		for (const kind of ["ship_red", "push"] as const) {
			add(kind, kind);
			add(`unselected-${kind}`, kind);
			add(`foreign-${kind}`, kind, "org-other");
		}
		add("recovered", "ship_red", "org-example", {
			report: { stillRed: false },
		});
		add("unresolved", "push", "org-example", {
			latestReport: { lessons: [{ verdict: "not_applied" }] },
		});
		add("still-red", "push", "org-example", { report: { stillRed: true } });

		const now = "2026-10-19T12:00:00Z";
		const scope = {
			orgId: "org-example",
			ids: [
				"ship_red",
				"push",
				"foreign-ship_red",
				"foreign-push",
				"recovered",
				"unresolved",
				"still-red",
			],
		};
		const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
		expect(ids(await overdueRepositoryObservations(db, now, scope))).toEqual([
			"ship_red",
		]);
		expect(
			ids(await settleAgedRepositoryPushObservations(db, now, scope)),
		).toEqual(["push"]);
		expect(
			await getRepositoryObservation(db, scope.orgId, "push"),
		).toMatchObject({
			disposition: "cancelled",
			metadata: { event: { kind: "push" }, settledAt: now },
		});

		// Both excluded groups are still eligible; the first claim and settlement are not.
		expect(ids(await overdueRepositoryObservations(db, now))).toEqual([
			"foreign-ship_red",
			"unselected-ship_red",
		]);
		expect(ids(await settleAgedRepositoryPushObservations(db, now))).toEqual([
			"foreign-push",
			"unselected-push",
		]);
	} finally {
		sqlite.close();
	}
});
