import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { docsBuilds, docsReleases, docsSites } from "../../schema/docs-sites";
import { organizations } from "../../schema/organizations";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import {
	activateDocsBuild,
	type ActivateDocsBuildParams,
	listDocsReleases,
} from "./releases";
import { getDocsSiteById } from "./sites";

const ACTOR = {
	type: "external_agent",
	id: "agent-release-test",
	sessionId: "session-release-test",
};
const databases: DatabaseSync[] = [];

afterEach(() => {
	for (const sqlite of databases.splice(0)) sqlite.close();
});

async function setup() {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec(schemaDdl(organizations, docsSites, docsBuilds, docsReleases));
	sqlite.exec("PRAGMA foreign_keys = ON");
	const db = createDbQueryClient(createD1Facade(sqlite));
	await db.insert(organizations).values({
		id: "org-release-test",
		name: "Release Test",
		slug: "release-test",
		descopeTenantId: "tenant-release-test",
	});
	await db.insert(docsSites).values(
		["site-release", "site-other"].map((id) => ({
			id,
			orgSlug: "release-test",
			slug: id,
			title: "Release Test",
			description: "Local release fixture",
			canonicalUrl: `https://${id}.example`,
			sourceProvider: "artifacts" as const,
		})),
	);
	await db.insert(docsBuilds).values([
		{ id: "build-complete", siteId: "site-release", status: "complete" },
		{ id: "build-failed", siteId: "site-release", status: "failed" },
		{ id: "build-old", siteId: "site-release", status: "complete" },
		{ id: "build-other", siteId: "site-other", status: "complete" },
	]);
	const params: ActivateDocsBuildParams = {
		siteId: "site-release",
		orgSlug: "release-test",
		buildId: "build-complete",
		action: "publish",
		actor: ACTOR,
	};
	return { db, sqlite, params };
}

describe("Docs activation and release receipt atomicity", () => {
	it("keeps the live build and receipts intact if recording a rollback fails, then permits retry", async () => {
		const { db, sqlite, params } = await setup();
		const initial = await activateDocsBuild(db, params);
		const replacement = await activateDocsBuild(db, {
			...params,
			buildId: "build-old",
			actor: { type: "user", id: "publisher-test", sessionId: null },
		});
		const rollback = {
			...params,
			action: "rollback" as const,
			actor: {
				type: "tedi",
				id: "rollback-test",
				sessionId: "rollback-session",
			},
		};
		const updatedAt = "2001-01-02 00:00:00";
		await db
			.update(docsSites)
			.set({ updatedAt })
			.where(eq(docsSites.id, params.siteId));

		// ABORT cancels only the insert. The distinct error proves the site
		// update ran first, so restoring it requires the D1 batch to roll back.
		sqlite.exec(`
			CREATE TRIGGER fail_release_receipt
			BEFORE INSERT ON docs_releases
			BEGIN
				SELECT CASE WHEN
					(SELECT active_build_id FROM docs_sites WHERE id = NEW.site_id) IS NEW.build_id
				THEN RAISE(ABORT, 'injected receipt storage failure after site update')
				ELSE RAISE(ABORT, 'receipt executed without successful site update') END;
			END;
		`);
		await expect(activateDocsBuild(db, rollback)).rejects.toThrow(
			"injected receipt storage failure after site update",
		);
		expect(await getDocsSiteById(db, params.siteId)).toEqual({
			...replacement.site,
			updatedAt,
		});
		expect(await listDocsReleases(db, params.siteId)).toEqual([
			replacement.release,
			initial.release,
		]);

		sqlite.exec("DROP TRIGGER fail_release_receipt");
		const retried = await activateDocsBuild(db, rollback);
		expect(retried.site).toMatchObject({
			activeBuildId: "build-complete",
			updatedAt: expect.not.stringMatching(updatedAt),
		});
		expect(await getDocsSiteById(db, params.siteId)).toEqual(retried.site);
		const receipts = await listDocsReleases(db, params.siteId);
		expect(receipts).toEqual([
			retried.release,
			replacement.release,
			initial.release,
		]);
		expect(receipts).toMatchObject([
			{
				siteId: params.siteId,
				buildId: "build-complete",
				previousBuildId: "build-old",
				action: "rollback",
				actorType: "tedi",
				actorId: "rollback-test",
				actorSessionId: "rollback-session",
			},
			{
				siteId: params.siteId,
				buildId: "build-old",
				previousBuildId: "build-complete",
				action: "publish",
				actorType: "user",
				actorId: "publisher-test",
				actorSessionId: null,
			},
			{
				siteId: params.siteId,
				buildId: "build-complete",
				previousBuildId: null,
				action: "publish",
				actorType: ACTOR.type,
				actorId: ACTOR.id,
				actorSessionId: ACTOR.sessionId,
			},
		]);
	});

	it("requires the checked source and refuses to use a rollback receipt as a delegation baseline", async () => {
		const { db, params } = await setup();
		const baseline = await activateDocsBuild(db, {
			...params,
			buildId: "build-old",
		});
		const source = {
			sourceProvider: "github" as const,
			repositoryUrl: "https://github.com/example/project.git",
			contentRoot: "docs/public",
		};
		await db
			.update(docsSites)
			.set(source)
			.where(eq(docsSites.id, params.siteId));
		const sourceRevision = "a".repeat(40);
		await db
			.update(docsBuilds)
			.set({
				sourceBranch: "main",
				sourceRevision,
				phase: "ready",
				manifestKey: "test-manifest.json",
				requestedByType: ACTOR.type,
				requestedById: ACTOR.id,
			})
			.where(eq(docsBuilds.id, params.buildId));

		const guard = {
			sourceRevision,
			previousBuildId: "build-old",
			previousReleaseId: baseline.release.id,
			canonicalUrl: baseline.site.canonicalUrl,
			repositoryUrl: source.repositoryUrl,
		};
		await expect(
			activateDocsBuild(db, {
				...params,
				guard: {
					...guard,
					sourceRevision: "b".repeat(40),
				},
			}),
		).rejects.toThrow("does not match its delegated release");
		await db
			.update(docsSites)
			.set({ contentRoot: "docs/internal" })
			.where(eq(docsSites.id, params.siteId));
		await expect(activateDocsBuild(db, { ...params, guard })).rejects.toThrow(
			"concurrent activation race",
		);
		await db
			.update(docsSites)
			.set({ contentRoot: source.contentRoot })
			.where(eq(docsSites.id, params.siteId));

		const guarded = await activateDocsBuild(db, { ...params, guard });
		const rollback = await activateDocsBuild(db, {
			...params,
			action: "rollback",
			buildId: guard.previousBuildId,
		});
		await expect(
			activateDocsBuild(db, {
				...params,
				guard: { ...guard, previousReleaseId: rollback.release.id },
			}),
		).rejects.toThrow("concurrent activation race");
		expect(await listDocsReleases(db, params.siteId)).toEqual([
			rollback.release,
			guarded.release,
			baseline.release,
		]);
		expect(await getDocsSiteById(db, params.siteId)).toEqual(rollback.site);
	});

	it.each([
		{
			name: "wrong organization",
			override: { orgSlug: "another-org" },
			error: /Documentation site not found/,
		},
		{
			name: "failed build",
			override: { buildId: "build-failed" },
			error: /Completed documentation build not found/,
		},
		{
			name: "wrong-site build",
			override: { buildId: "build-other" },
			error: /Completed documentation build not found/,
		},
	])("rejects $name without writes", async ({ override, error }) => {
		const { db, sqlite, params } = await setup();
		const changes = sqlite.prepare("SELECT total_changes() AS count");
		const changesBefore = changes.get();
		await expect(
			activateDocsBuild(db, { ...params, ...override }),
		).rejects.toThrow(error);
		expect(changes.get()).toEqual(changesBefore);
	});
});
