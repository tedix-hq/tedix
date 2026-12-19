import assert from "node:assert/strict";
import { describe, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import {
	type DocsBuild,
	docsBuilds,
	docsChanges,
	docsSites,
} from "../../schema/docs-sites";
import { organizations } from "../../schema/organizations";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { getDocsChange, syncDocsChangeValidation } from "./changes";

async function setup(
	buildStatus: DocsBuild["status"] = "complete",
	buildSiteId = "site-1",
) {
	let beforeUpdate: { sql: string; params: unknown[] } | undefined;
	let raced: Promise<{ affectedRows: number }> | undefined;
	let engine: PostgresTestEngine;
	const store = await createMigratedPostgres((query) => {
		if (!query.startsWith('update "docs_changes"') || !beforeUpdate) return;
		const write = beforeUpdate;
		beforeUpdate = undefined;
		// The shared session runs this competing write before the logged update.
		raced = engine.query(write.sql, write.params);
	});
	onTestFinished(store.close);
	const { db } = store;
	engine = store.engine;
	await db.insert(coreTable(db, organizations)).values({
		id: "org-docs",
		name: "Docs Org",
		slug: "docs-org",
		descopeTenantId: "org_docs",
	});
	for (const id of ["site-1", "site-2"]) {
		await db.insert(coreTable(db, docsSites)).values({
			id,
			orgSlug: "docs-org",
			slug: id,
			title: "Example Docs",
			description: "Reference",
			canonicalUrl: `https://${id}.docs.example`,
			sourceProvider: "generic",
		});
	}
	await db.insert(coreTable(db, docsBuilds)).values([
		{ id: "build-a", siteId: buildSiteId, status: buildStatus },
		{ id: "build-b", siteId: "site-1", status: "queued" },
	]);
	await db.insert(coreTable(db, docsChanges)).values({
		id: "change-1",
		siteId: "site-1",
		status: "validating",
		previewBuildId: "build-a",
		path: "docs/index.md",
		message: "Clarify introduction",
		baseRevision: "base",
		proposalBranch: "proposal/change-1",
		proposalRevision: "proposal",
		contentSha256: "content-hash",
		proposedByType: "external_agent",
		proposedById: "example-agent",
		updatedAt: "2026-01-01 00:00:00",
	});
	const change = await getDocsChange(db, "change-1");
	assert.ok(change);
	return {
		db,
		engine,
		change,
		race(sql: string, params: unknown[] = []) {
			beforeUpdate = { sql, params };
		},
		async racedRows() {
			return (await raced)?.affectedRows;
		},
	};
}

describe("documentation change validation CAS", () => {
	for (const [buildStatus, expected] of [
		["complete", "validated"],
		["failed", "rejected"],
	] as const) {
		it(`transitions a ${buildStatus} preview to ${expected}`, async () => {
			const { db, change } = await setup(buildStatus);
			const result = await syncDocsChangeValidation(db, change);
			assert.equal(result.status, expected);
			assert.equal(result.previewBuildId, "build-a");
			assert.deepEqual(await getDocsChange(db, change.id), result);
			assert.deepEqual(await syncDocsChangeValidation(db, change), result);
		});

		it(`ignores a ${buildStatus} build belonging to another site`, async () => {
			const { db, change } = await setup(buildStatus, "site-2");
			assert.deepEqual(await syncDocsChangeValidation(db, change), change);
			assert.deepEqual(await getDocsChange(db, change.id), change);
		});

		it(`does not apply build A's ${buildStatus} result to replacement B`, async () => {
			const context = await setup(buildStatus);
			const { db, change } = context;
			context.race(
				"UPDATE docs_changes SET preview_build_id = 'build-b', updated_at = 'replacement' WHERE id = 'change-1'",
			);
			const result = await syncDocsChangeValidation(db, change);
			assert.equal(await context.racedRows(), 1);
			assert.equal(result.status, "validating");
			assert.equal(result.previewBuildId, "build-b");
			assert.equal(result.updatedAt, "replacement");
			assert.deepEqual(await getDocsChange(db, change.id), result);
		});

		for (const terminal of ["committed", "rejected"] as const) {
			it(`preserves concurrent ${terminal} against a ${buildStatus} result`, async () => {
				const context = await setup(buildStatus);
				const { db, change } = context;
				context.race(
					"UPDATE docs_changes SET status = $1, committed_revision = 'winner', updated_at = 'terminal' WHERE id = 'change-1'",
					[terminal],
				);
				const result = await syncDocsChangeValidation(db, change);
				assert.equal(await context.racedRows(), 1);
				assert.equal(result.status, terminal);
				assert.equal(result.committedRevision, "winner");
				assert.equal(result.updatedAt, "terminal");
				assert.deepEqual(await getDocsChange(db, change.id), result);
			});
		}
	}

	for (const status of [
		"queued",
		"running",
		"missing",
		"no-preview",
	] as const) {
		it(`leaves a ${status} preview unchanged`, async () => {
			const { db, engine, change } = await setup(
				status === "running" ? "running" : "queued",
			);
			if (status === "missing")
				await engine.exec("DELETE FROM docs_builds WHERE id = 'build-a'");
			if (status === "no-preview")
				await engine.exec("UPDATE docs_changes SET preview_build_id = NULL");
			const current = await getDocsChange(db, change.id);
			assert.deepEqual(await syncDocsChangeValidation(db, change), current);
			assert.deepEqual(await getDocsChange(db, change.id), current);
		});
	}

	for (const status of [
		"proposed",
		"validated",
		"committed",
		"rejected",
	] as const) {
		it(`returns the fresh ${status} row for stale validating input`, async () => {
			const { db, engine, change } = await setup();
			await engine.query("UPDATE docs_changes SET status = $1", [status]);
			const current = await getDocsChange(db, change.id);
			assert.deepEqual(await syncDocsChangeValidation(db, change), current);
			assert.deepEqual(await getDocsChange(db, change.id), current);
		});
	}

	it("uses the fresh preview and status instead of stale caller fields", async () => {
		const { db, change } = await setup();
		const result = await syncDocsChangeValidation(db, {
			...change,
			status: "committed",
			previewBuildId: "build-b",
		});
		assert.equal(result.status, "validated");
		assert.equal(result.previewBuildId, "build-a");
	});

	it("does not transition a change moved to another site during validation", async () => {
		const context = await setup();
		const { db, change } = context;
		context.race("UPDATE docs_changes SET site_id = 'site-2'");
		const result = await syncDocsChangeValidation(db, change);
		assert.equal(await context.racedRows(), 1);
		assert.equal(result.status, "validating");
		assert.equal(result.siteId, "site-2");
		assert.deepEqual(await getDocsChange(db, change.id), result);
	});
});
