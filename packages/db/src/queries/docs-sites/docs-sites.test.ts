import { expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { docsBuilds } from "../../schema/docs-sites";
import { organizations } from "../../schema/organizations";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import {
	createDocsBuild,
	getDocsBuild,
	updateDocsBuildProgress,
} from "./builds";
import { activateDocsBuild, listDocsReleases } from "./releases";
import {
	getDocsSiteById,
	getRuntimeDocsSiteBySlug,
	upsertDocsSite,
} from "./sites";

const ACTOR = {
	type: "external_agent",
	id: "agent-docs",
	sessionId: "session-docs",
};
const SITE_ID = "site-1";

async function setup(
	onQuery?: (query: string, engine: PostgresTestEngine) => void,
) {
	let engine: PostgresTestEngine;
	const store = await createMigratedPostgres(
		onQuery && ((query) => onQuery(query, engine)),
	);
	onTestFinished(store.close);
	const { db } = store;
	engine = store.engine;
	await db.insert(coreTable(db, organizations)).values({
		id: "org-docs",
		name: "Docs Org",
		slug: "docs-org",
		descopeTenantId: "org_docs",
	});
	const site = await upsertDocsSite(db, {
		id: SITE_ID,
		orgSlug: "docs-org",
		slug: "handbook",
		title: "Tedix Docs",
		description: "Reference",
		locale: "en",
		canonicalUrl: "https://handbook.docs.example",
		sourceProvider: "github",
		sourceAuthMode: "connection",
		repositoryUrl: "https://github.com/example/docs",
		artifactsRepository: null,
		branch: "main",
		contentRoot: "docs",
		accessMode: "organization",
	});
	return { db, engine, site };
}

it("binds a docs domain's site slug to the owning identity-provider tenant", async () => {
	const { db, site } = await setup();
	await db.insert(coreTable(db, organizations)).values({
		id: "org-other",
		name: "Other Org",
		slug: "other-org",
		descopeTenantId: "org_other",
	});
	await upsertDocsSite(db, {
		...site,
		id: "site-2",
		orgSlug: "other-org",
		slug: "runbooks",
		canonicalUrl: "https://runbooks.docs.example",
	});

	await expect(getRuntimeDocsSiteBySlug(db, "runbooks")).resolves.toMatchObject(
		{
			id: "site-2",
			descopeTenantId: "org_other",
		},
	);
});

it("allows a failed build to run again", async () => {
	const { db, site } = await setup();
	const build = await createDocsBuild(db, {
		siteId: site.id,
		sourceBranch: "main",
		requestedBy: ACTOR,
	});
	await updateDocsBuildProgress(db, {
		buildId: build.id,
		status: "failed",
		phase: "rendering",
		error: "renderer crashed",
	});
	expect(await getDocsBuild(db, build.id)).toMatchObject({ status: "failed" });

	await updateDocsBuildProgress(db, {
		buildId: build.id,
		status: "running",
		phase: "rendering",
	});
	expect(await getDocsBuild(db, build.id)).toMatchObject({
		status: "running",
		error: null,
	});
});

it("preserves the winning activation without recording a release for the loser", async () => {
	let competing: Promise<{ affectedRows: number }> | undefined;
	const { db, site } = await setup((query, engine) => {
		// The shared session runs the competing write before the logged activation.
		if (
			!competing &&
			query.includes('update "docs_sites" set "active_build_id"')
		)
			competing = engine.query(
				"UPDATE docs_sites SET active_build_id = $1 WHERE id = $2",
				["build-competing", SITE_ID],
			);
	});
	await db.insert(coreTable(db, docsBuilds)).values(
		["build-target", "build-competing"].map((id) => ({
			id,
			siteId: site.id,
			status: "complete" as const,
			phase: "ready",
		})),
	);

	await expect(
		activateDocsBuild(db, {
			buildId: "build-target",
			orgSlug: site.orgSlug,
			siteId: site.id,
			action: "publish",
			actor: ACTOR,
		}),
	).rejects.toThrow(/lost a concurrent activation race/);
	expect((await competing)?.affectedRows).toBe(1);
	expect(await getDocsSiteById(db, site.id)).toMatchObject({
		activeBuildId: "build-competing",
	});
	expect(await listDocsReleases(db, site.id)).toEqual([]);
});
