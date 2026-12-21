import { expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { workItems } from "../schema/work-items";
import { createMigratedStore } from "../test/migrated-stores";
import { getRepositoryObservation } from "./repository-observations";
import { overdueRepositoryObservations } from "./repository-observer-claims";
import { settleAgedRepositoryPushObservations } from "./repository-observer-settlement";

it.each(["postgres", "d1"] as const)(
	"claims and settles only the scheduled organization's selected work on %s",
	async (store) => {
		const { db, sqlite, engine, close } = await createMigratedStore(store);
		onTestFinished(close);
		sqlite?.exec(`
			DROP INDEX idx_work_items_open_repository_observation_columns;
			DROP INDEX idx_work_items_deferred_repository_wake_columns;
		`);
		await (sqlite ?? engine).exec(`
			INSERT INTO organizations (id, name, slug) VALUES
			('org-example','Example','example'), ('org-other','Other','other')
		`);
		const add = (
			id: string,
			kind: "ship_red" | "push",
			org = "org-example",
			metadata = {},
		) =>
			db.insert(coreTable(db, workItems)).values({
				id,
				orgId: org,
				title: "Example",
				disposition: "accepted",
				deadline: "2026-10-17T12:30:00Z",
				admissionSpecRevision: "spec-example",
				createdAt: "2026-10-17T12:00:00Z",
				metadata: {
					repositoryObserver: 1,
					event: { kind, repository: "example/app", branch: "main", sha: id },
					...metadata,
				},
			});
		for (const kind of ["ship_red", "push"] as const) {
			await add(kind, kind);
			await add(`unselected-${kind}`, kind);
			await add(`foreign-${kind}`, kind, "org-other");
		}
		await add("recovered", "ship_red", "org-example", {
			report: { stillRed: false },
		});
		await add("unresolved", "push", "org-example", {
			latestReport: { lessons: [{ verdict: "not_applied" }] },
		});
		await add("still-red", "push", "org-example", {
			report: { stillRed: true },
		});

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
	},
);
