import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import { workspaceOutputIndex } from "@tedix/db/schema-pg/tables/workspaces";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import type { BaseContext } from "../rpc/orpc";

const object = vi.hoisted(() => ({ get: vi.fn(), remove: vi.fn() }));
vi.mock("./workspace-output-storage-reads", () => ({
	getOsOutput: object.get,
}));
vi.mock("./workspace-output-storage-writes", () => ({
	deleteOsOutput: object.remove,
}));
vi.mock("./os-workspace-visibility", () => ({
	assertOsWorkspaceChildVisible: vi.fn(),
	assertOsWorkspaceVisible: vi.fn(),
}));
import { purgeArchivedOsItems } from "./os-archived-purge";

let context: BaseContext;
let db: DbClient;
const purge = (dryRun: boolean) =>
	withCoreStore(context.env, () =>
		purgeArchivedOsItems(
			context,
			{ kinds: ["outputs"], dryRun },
			{ workspacePreferenceNamespace: "test", now: () => 0 },
		),
	);

function indexed(outputId: string) {
	return {
		id: `${outputId}:1`,
		organizationId: "org-1",
		workspaceId: "ws-1",
		outputId,
		revision: 1,
		revisionId: `${outputId}-r1`,
		isCurrent: 1,
		outputKind: "document" as const,
		title: outputId,
		status: "archived" as const,
		outputCreatedByKind: "user" as const,
		outputCreatedById: "u-1",
		outputCreatedAt: "2026-10-01",
		revisionCreatedByKind: "user" as const,
		revisionCreatedById: "u-1",
		revisionCreatedAt: "2026-10-01",
		updatedAt: "2026-10-01",
	};
}

beforeEach(async () => {
	vi.resetAllMocks();
	const fixture = await migratedCoreFixture();
	db = fixture.db;
	await seedCoreOrganizations(db, "org-1");
	context = {
		organizationId: "org-1",
		db,
		env: { CORE_STORE: "postgres", CORE_DATABASE_URL: fixture.url },
		headers: new Headers(),
	} as BaseContext;
});

describe("indexed output purge", () => {
	it("confirms every indexed candidate through object storage and skips missing or active outputs", async () => {
		for (const id of ["archived", "active", "missing"])
			await db.insert(workspaceOutputIndex).values(indexed(id));
		object.get.mockImplementation(async (_db, { outputId }) =>
			outputId === "missing"
				? undefined
				: {
						id: outputId,
						organizationId: "org-1",
						workspaceId: "ws-1",
						status: outputId === "active" ? "active" : "archived",
					},
		);
		const result = await purge(true);
		expect(result.outputs).toMatchObject({
			examined: 3,
			eligible: 1,
			deleted: 0,
			skipped: 2,
			skippedByReason: { not_archived: 2 },
			sampleIds: ["archived"],
			remaining: 0,
		});
		expect(object.get).toHaveBeenCalledTimes(3);
		for (const id of ["archived", "active", "missing"])
			expect(object.get).toHaveBeenCalledWith(expect.anything(), {
				organizationId: "org-1",
				outputId: id,
			});
		expect(object.remove).not.toHaveBeenCalled();
	});

	it("audits a deletion when another output in the same chunk fails", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values([indexed("deleted"), indexed("failed")]);
		const failure = new Error("Output read failed");
		object.get.mockImplementation(async (_db, { outputId }) => {
			if (outputId === "failed") throw failure;
			return { workspaceId: "ws-1", status: "archived" };
		});
		object.remove.mockResolvedValue(true);

		await expect(purge(false)).rejects.toBe(failure);

		const receipts = await db
			.select({
				action: auditEvents.action,
				resourceId: auditEvents.resourceId,
			})
			.from(auditEvents);
		expect(receipts).toEqual([
			{ action: "os.output.deleted", resourceId: "deleted" },
		]);
	});
});
