import { DatabaseSync } from "node:sqlite";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../../query-client";
import { osOutputs } from "../../tenant-store/outputs-schema";
import { workspaceOutputIndex } from "../../schema/workspace-feed";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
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

	// os_outputs is a workspace tenant-store table absent from Postgres core;
	// only the D1 shared schema could hold it beside the index.
	it("ignores a shared-only output", async () => {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(schemaDdl(workspaceOutputIndex, osOutputs));
		const db = createDbQueryClient(createD1Facade(sqlite));
		await db.insert(osOutputs).values({
			id: params.outputId,
			organizationId: params.organizationId,
			workspaceId: "shared-ws",
			kind: "document",
			title: "Shared plan",
			status: "active",
			currentRevisionId: "shared-rev",
			createdByKind: "user",
			createdById: "user-1",
			createdAt: "2026-11-07",
			updatedAt: "2026-11-07",
		});
		expect(await getWorkspaceOutputLocation(db, params)).toBeUndefined();
	});

	it("prefers a current index entry over a higher retired revision", async () => {
		await db
			.insert(coreTable(db, workspaceOutputIndex))
			.values([indexRow(1, "current-ws", 1), indexRow(2, "retired-ws")]);
		expect(await getWorkspaceOutputLocation(db, params)).toEqual({
			workspaceId: "current-ws",
		});
	});

	it("locates a retired output using its latest indexed revision", async () => {
		await db
			.insert(coreTable(db, workspaceOutputIndex))
			.values([indexRow(1, "old-ws"), indexRow(2, "latest-ws")]);
		expect(await getWorkspaceOutputLocation(db, params)).toEqual({
			workspaceId: "latest-ws",
		});
	});

	it("does not locate another organization's output", async () => {
		await db
			.insert(coreTable(db, workspaceOutputIndex))
			.values({ ...indexRow(1, "other-ws", 1), organizationId: "org-2" });
		expect(await getWorkspaceOutputLocation(db, params)).toBeUndefined();
	});
});
