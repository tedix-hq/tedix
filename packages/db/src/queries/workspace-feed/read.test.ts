import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { workspaceOutputIndex } from "../../schema-pg/tables/workspaces";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getWorkspaceOutputLocation } from "./read";

const params = { organizationId: "org-1", outputId: "out-1" };

function indexRow(revision: number, workspaceId: string, isCurrent = 0) {
	return {
		id: `out-1:${revision}`,
		...params,
		workspaceId,
		revision,
		revisionId: `rev-${revision}`,
		isCurrent,
		outputKind: "document" as const,
		title: "Plan",
		status: "active" as const,
		outputCreatedByKind: "user" as const,
		outputCreatedById: "user-1",
		outputCreatedAt: "2026-11-07",
		revisionCreatedByKind: "user" as const,
		revisionCreatedById: "user-1",
		revisionCreatedAt: "2026-11-07",
		updatedAt: "2026-11-07",
	};
}

describe("getWorkspaceOutputLocation", () => {
	let db: DbQueryClient;

	beforeEach(async () => {
		const store = await createMigratedPostgres();
		onTestFinished(store.close);
		await store.engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1'), ('org-2','Other','org-2')",
		);
		db = store.db;
	});

	it("returns undefined for a missing index entry without a shared table", async () => {
		expect(await getWorkspaceOutputLocation(db, params)).toBeUndefined();
	});

	it("prefers a current index entry over a higher retired revision", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values([indexRow(1, "current-ws", 1), indexRow(2, "retired-ws")]);
		expect(await getWorkspaceOutputLocation(db, params)).toEqual({
			workspaceId: "current-ws",
		});
	});

	it("locates a retired output using its latest indexed revision", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values([indexRow(1, "old-ws"), indexRow(2, "latest-ws")]);
		expect(await getWorkspaceOutputLocation(db, params)).toEqual({
			workspaceId: "latest-ws",
		});
	});

	it("does not locate another organization's output", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values({ ...indexRow(1, "other-ws", 1), organizationId: "org-2" });
		expect(await getWorkspaceOutputLocation(db, params)).toBeUndefined();
	});
});
