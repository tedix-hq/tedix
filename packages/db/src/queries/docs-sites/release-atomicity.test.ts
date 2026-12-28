import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	activateDocsBuild,
	type ActivateDocsBuildParams,
	listDocsReleases,
} from "./releases";
import { getDocsSiteById } from "./sites";
import { organizations } from "../../schema-pg/tables/access";
import { docsBuilds, docsSites } from "../../schema-pg/tables/cms";

const ACTOR = {
	type: "external_agent",
	id: "agent-release-test",
	sessionId: "session-release-test",
};

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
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
	return { db, engine, docsSites, docsBuilds, params };
}

describe("Docs activation and release receipt atomicity", () => {
	it("keeps the live build and receipts intact if recording a rollback fails, then permits retry", async () => {
		const { db, engine, docsSites, params } = await setup();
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

		// The receipt insert reads the site update's RETURNING row, so reaching
		// this trigger proves the update ran; restoring it requires a rollback.
		await engine.exec(`
			CREATE FUNCTION fail_release_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'injected receipt storage failure after site update'; END $$;
			CREATE TRIGGER fail_release_receipt BEFORE INSERT ON docs_releases
			FOR EACH ROW EXECUTE FUNCTION fail_release_receipt();
		`);
		await expect(activateDocsBuild(db, rollback)).rejects.toMatchObject({
			cause: {
				message: "injected receipt storage failure after site update",
			},
		});
		expect(await getDocsSiteById(db, params.siteId)).toEqual({
			...replacement.site,
			updatedAt,
		});
		expect(await listDocsReleases(db, params.siteId)).toEqual([
			replacement.release,
			initial.release,
		]);

		await engine.exec(
			"DROP TRIGGER fail_release_receipt ON docs_releases; DROP FUNCTION fail_release_receipt()",
		);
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
		const { db, docsSites, docsBuilds, params } = await setup();
		const baseline = await activateDocsBuild(db, {
			...params,
			buildId: "build-old",
		});
		const source = {
			sourceProvider: "github" as const,
			repositoryUrl: "https://github.com/example/project.git",
			contentRoot: "docs",
			accessMode: "organization" as const,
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
			contentRoot: source.contentRoot,
			accessMode: source.accessMode,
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
		for (const change of [
			{ contentRoot: "docs/public" },
			{ accessMode: "public" as const },
		]) {
			await db
				.update(docsSites)
				.set({ ...source, ...change })
				.where(eq(docsSites.id, params.siteId));
			await expect(activateDocsBuild(db, { ...params, guard })).rejects.toThrow(
				"concurrent activation race",
			);
		}
		await db
			.update(docsSites)
			.set(source)
			.where(eq(docsSites.id, params.siteId));

		const guarded = await activateDocsBuild(db, { ...params, guard });
		expect(guarded.site.accessMode).toBe("organization");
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
		const { db, engine, params } = await setup();
		// xmin changes on any rewrite, including an update to identical values.
		const rows = async () =>
			(
				await engine.query(
					`SELECT 'site' AS kind, xmin::text AS version, to_jsonb(t) AS row FROM docs_sites t
					UNION ALL SELECT 'build', xmin::text, to_jsonb(t) FROM docs_builds t
					UNION ALL SELECT 'release', xmin::text, to_jsonb(t) FROM docs_releases t
					ORDER BY 1, 3`,
				)
			).rows;
		const before = await rows();
		await expect(
			activateDocsBuild(db, { ...params, ...override }),
		).rejects.toThrow(error);
		expect(await rows()).toEqual(before);
	});
});
