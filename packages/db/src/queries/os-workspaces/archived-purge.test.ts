import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../../schema/workspace-feed";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	countArchivedOsOutputPurgeCandidates,
	listArchivedOsOutputPurgeCandidateIds,
} from "./archived-purge";

function indexed(outputId: string, revision = 1) {
	return {
		id: `${outputId}:${revision}`,
		organizationId: "org-1",
		workspaceId: "ws-1",
		outputId,
		revision,
		revisionId: `${outputId}-r${revision}`,
		isCurrent: 1,
		outputKind: "document" as const,
		title: outputId,
		status: "archived" as const,
		outputCreatedByKind: "user" as const,
		outputCreatedById: "u-1",
		outputCreatedAt: "2026-10-01T00:00:00.000Z",
		revisionCreatedByKind: "user" as const,
		revisionCreatedById: "u-1",
		revisionCreatedAt: "2026-10-01T00:00:00.000Z",
		updatedAt: "2026-10-02T00:00:00.000Z",
	};
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id, name, slug) VALUES ('org-1', 'Org 1', 'org-1'), ('org-2', 'Org 2', 'org-2')",
	);
	return {
		db,
		engine,
		workspaceOutputIndex: coreTable(db, d1WorkspaceOutputIndex),
	};
}

describe("archived output purge candidates", () => {
	it("pages and counts current archived index rows without shared document tables", async () => {
		const { db, workspaceOutputIndex } = await fixture();
		for (const row of [
			indexed("b"),
			indexed("a"),
			indexed("c"),
			{ ...indexed("active"), status: "active" as const },
			{ ...indexed("retired"), isCurrent: 0 },
			{ ...indexed("foreign"), organizationId: "org-2" },
		])
			await db.insert(workspaceOutputIndex).values(row);
		const scope = { organizationId: "org-1" };
		expect(
			await listArchivedOsOutputPurgeCandidateIds(db, { ...scope, limit: 2 }),
		).toEqual(["a", "b"]);
		expect(await countArchivedOsOutputPurgeCandidates(db, scope)).toBe(3);
		const next = { ...scope, afterId: "b" };
		expect(
			await listArchivedOsOutputPurgeCandidateIds(db, { ...next, limit: 2 }),
		).toEqual(["c"]);
		expect(await countArchivedOsOutputPurgeCandidates(db, next)).toBe(1);
		expect(
			await countArchivedOsOutputPurgeCandidates(db, {
				...scope,
				afterId: "z",
			}),
		).toBe(0);
	});

	it("applies the same exclusive time cutoff to listing and counting", async () => {
		const { db, workspaceOutputIndex } = await fixture();
		await db
			.insert(workspaceOutputIndex)
			.values([
				indexed("before"),
				{ ...indexed("equal"), updatedAt: "2026-10-03T00:00:00.000Z" },
				{ ...indexed("after"), updatedAt: "2026-10-04T00:00:00.000Z" },
			]);
		const scope = {
			organizationId: "org-1",
			archivedBefore: "2026-10-03T00:00:00.000Z",
		};
		expect(
			await listArchivedOsOutputPurgeCandidateIds(db, { ...scope, limit: 10 }),
		).toEqual(["before"]);
		expect(await countArchivedOsOutputPurgeCandidates(db, scope)).toBe(1);
	});

	it("ignores shared-only rows and stale shared status, and deduplicates indexed ids", async () => {
		const { db, engine, workspaceOutputIndex } = await fixture();
		// Core Postgres has no shared os_outputs table, so these reads cannot consult it.
		expect(
			(await engine.query("SELECT to_regclass('os_outputs') AS t")).rows,
		).toEqual([{ t: null }]);
		await db
			.insert(workspaceOutputIndex)
			.values([
				indexed("indexed"),
				indexed("indexed", 2),
				{ ...indexed("shared-only"), status: "active" },
			]);
		const scope = { organizationId: "org-1" };
		expect(
			await listArchivedOsOutputPurgeCandidateIds(db, { ...scope, limit: 10 }),
		).toEqual(["indexed"]);
		expect(await countArchivedOsOutputPurgeCandidates(db, scope)).toBe(1);
	});
});
