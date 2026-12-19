import { createRouterClient } from "@orpc/server";
import {
	getRecentAppCatalogSyncLogs,
	startCatalogSnapshotSyncLog,
} from "@tedix/db/queries/catalog/sync-logs";
import {
	createMigratedPostgres,
	testPostgresUrl,
} from "@tedix/db/test/test-postgres";
import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { importCatalogSnapshot } from "./snapshot-import";

it("records a dispatch failure and allows retrying the same snapshot id", async () => {
	const { db, close } = await createMigratedPostgres();
	try {
		const dispatchError = new Error("Workflow create failed");
		const snapshotId = "6f0a49a2-8c5f-4d0b-a2e6-1f2d3c4b5a69";
		const create = vi
			.fn()
			.mockRejectedValue(dispatchError)
			.mockRejectedValueOnce(dispatchError)
			.mockImplementationOnce(async () => {
				await startCatalogSnapshotSyncLog(db, snapshotId);
				return {};
			});
		const get = vi.fn().mockResolvedValue({
			status: vi.fn().mockRejectedValue(new Error("Instance not found")),
		});
		const importSnapshot = createRouterClient(importCatalogSnapshot, {
			context: {
				authType: "apikey",
				apiKey: {
					id: "key-test",
					organizationId: "org-test",
					name: "Catalog test",
					scopes: ["catalog:manage"],
				},
				organizationId: "org-test",
				db,
				headers: new Headers(),
				env: {
					TEDIX_FLEET_AUTHORITY_MODE: "co-located",
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: testPostgresUrl(),
					BROWSER: {},
					CATALOG_SYNC_WORKFLOW: { create, get },
				},
			} as unknown as BaseContext,
		});
		const workflowInstanceId = `catalog-snapshot-${snapshotId}`;
		const input = {
			snapshotId,
			feed: "supplier",
			url: "https://supplier.example",
			expression: "() => ({})",
			provenanceKey: "supplier",
		};

		await expect(importSnapshot(input)).rejects.toBe(dispatchError);
		const [failed] = await getRecentAppCatalogSyncLogs(db);
		expect(failed).toMatchObject({
			id: snapshotId,
			status: "failed",
			error: dispatchError.message,
			completedAt: expect.any(String),
		});

		await expect(importSnapshot(input)).resolves.toMatchObject({
			syncLogId: snapshotId,
			workflowInstanceId,
		});
		expect(create.mock.calls.map(([request]) => request.id)).toEqual([
			workflowInstanceId,
			workflowInstanceId,
		]);
		const running = {
			id: snapshotId,
			status: "running",
			error: null,
			completedAt: null,
		};
		expect(await getRecentAppCatalogSyncLogs(db)).toMatchObject([running]);

		// Even if a later create and lookup both fail, the Workflow owns the log.
		await expect(importSnapshot(input)).rejects.toBe(dispatchError);
		expect(await getRecentAppCatalogSyncLogs(db)).toMatchObject([running]);
	} finally {
		await close();
	}
});
