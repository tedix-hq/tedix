import { loadCloudflareConfigWorker } from "./wrangler-images-binding";

type Check = {
	detail: string;
	name: string;
	ok: boolean;
};

export type DatabaseAdapter = "d1" | "durableObjects" | "unknown";

function read(path: string): Promise<string> {
	return Bun.file(path).text();
}

function normalizeEmbeddedSource(source: string): string {
	return source.replaceAll('\\"', '"').replaceAll("\\n", "\n");
}

function detectAdapter(source: string): DatabaseAdapter {
	if (source.includes("durableObjects(")) return "durableObjects";
	if (source.includes("d1({") || source.includes("database: d1(")) {
		return "d1";
	}
	return "unknown";
}

function hasDurableObjectsContract(source: string): boolean {
	return (
		source.includes('binding: "DB_DO"') &&
		source.includes("name: cmsDatabaseName") &&
		source.includes('session: "auto"') &&
		source.includes("durableObjects(")
	);
}

export async function checkDatabaseArchitectureSource() {
	const [
		starterAstroConfig,
		templateSnapshot,
		starterWrangler,
		runtimeWorker,
		runtimeSource,
		tenantEntrypointSource,
		siteFetchSource,
		internalAdminHttpSource,
		databaseRuntimeAdminSource,
		cmsProxySource,
		cmsDoc,
	] = await Promise.all([
		read("apps/cms/templates/tedix/astro.config.mjs"),
		read("apps/cms/src/template-snapshot.ts"),
		read("apps/cms/templates/tedix/wrangler.jsonc"),
		loadCloudflareConfigWorker(
			"apps/cms-runtime/cloudflare.config.ts",
			"production",
		),
		read("apps/cms-runtime/src/index.ts"),
		read("apps/cms-runtime/src/tenant-entrypoint.ts"),
		read("apps/cms-runtime/src/cms-site-fetch.ts"),
		read("apps/cms-runtime/src/internal-admin-http.ts"),
		read("apps/cms-runtime/src/database-runtime-admin.ts"),
		read("apps/cms/src/agent/cms-proxy-site-overview.ts"),
		read("docs/engineering/emdash/cms.md"),
	]);

	const normalizedSnapshot = normalizeEmbeddedSource(templateSnapshot);
	const starterAdapter = detectAdapter(starterAstroConfig);
	const snapshotAdapter = detectAdapter(normalizedSnapshot);
	const starterUsesDurableObjects =
		hasDurableObjectsContract(starterAstroConfig);
	const snapshotUsesDurableObjects =
		hasDurableObjectsContract(normalizedSnapshot);
	const durableObjectsEnabled =
		starterAdapter === "durableObjects" || snapshotAdapter === "durableObjects";

	// The production Worker hosts EmDashDB as a SQLite export and binds DB_DO to it.
	const runtimeDeclaresDurableObject =
		runtimeWorker.exports?.EmDashDB?.type === "durable-object" &&
		runtimeWorker.exports.EmDashDB.storage === "sqlite" &&
		runtimeWorker.env?.DB_DO?.type === "durable-object" &&
		runtimeWorker.env.DB_DO.exportName === "EmDashDB";
	const runtimeFlags = runtimeWorker.compatibilityFlags ?? [];
	const runtimeUsesDeployableCompatibilityFlags =
		!runtimeFlags.includes("experimental") &&
		!runtimeFlags.includes("replica_routing") &&
		runtimeFlags.includes("nodejs_compat");
	const starterDeclaresDurableObject =
		/"durable_objects"\s*:/.test(starterWrangler) &&
		/"new_sqlite_classes"\s*:/.test(starterWrangler);
	const runtimeExposesDiagnostic =
		internalAdminHttpSource.includes("/_tedix/internal/database-runtime") &&
		siteFetchSource.includes("databaseRuntimeAdminResponse") &&
		databaseRuntimeAdminSource.includes("detectBundleDatabaseAdapter");
	const runtimeSupportsDurableObjects =
		runtimeSource.includes("EmDashDB") &&
		runtimeSource.includes("TenantEmDashDB") &&
		tenantEntrypointSource.includes("DB_DO: tenantEmDashDB") &&
		runtimeDeclaresDurableObject &&
		starterDeclaresDurableObject &&
		runtimeUsesDeployableCompatibilityFlags;

	const checks: Check[] = [
		{
			name: "starter database adapter",
			ok:
				starterAdapter === "durableObjects" &&
				snapshotAdapter === "durableObjects" &&
				starterUsesDurableObjects &&
				snapshotUsesDurableObjects,
			detail:
				'apps/cms/templates/tedix/astro.config.mjs and apps/cms/src/template-snapshot.ts should use durableObjects({ binding: "DB_DO", name: cmsDatabaseName, session: "auto" }) through the Worker-Loader-safe descriptor.',
		},
		{
			name: "durableObjects activation gate",
			ok: durableObjectsEnabled && runtimeSupportsDurableObjects,
			detail:
				"Emdash durableObjects() must be enabled with cms-runtime and the starter declaring/injecting the serializable EmDashDB RPC stub plus Durable Object bindings and SQLite migrations without production-blocked experimental flags.",
		},
		{
			name: "cms-runtime database diagnostic",
			ok: runtimeExposesDiagnostic,
			detail:
				"apps/cms-runtime should expose the protected database-runtime diagnostic that reports the active bundle's database adapter.",
		},
		{
			name: "operator overview exposes database runtime",
			ok:
				cmsProxySource.includes("databaseRuntime") &&
				cmsProxySource.includes("cms:database-architecture:validate") &&
				cmsProxySource.includes('currentBackend: "durableObjects"'),
			detail:
				"get_site_overview should tell tedis that Durable Object SQLite is the live CMS database backend and name the validator.",
		},
		{
			name: "docs capture database architecture gate",
			ok:
				cmsDoc.includes("cms:database-architecture:validate") &&
				cmsDoc.includes(
					"cms:database-architecture:validate -- --live --json",
				) &&
				cmsDoc.includes("durableObjects(") &&
				/Durable Object SQLite is the (production )?tenant database/.test(
					cmsDoc,
				) &&
				cmsDoc.includes("/_tedix/internal/database-runtime"),
			detail:
				"docs/engineering/emdash/cms.md should record the Durable Object SQLite production backend, the protected database-runtime diagnostic, and source/live validation commands.",
		},
	];

	return {
		checks,
		databaseRuntime: {
			durableObjectsEnabled,
			runtimeDeclaresDurableObject,
			runtimeUsesDeployableCompatibilityFlags,
			runtimeSupportsDurableObjects,
			snapshotAdapter,
			snapshotUsesDurableObjects,
			starterAdapter,
			starterDeclaresDurableObject,
			starterUsesDurableObjects,
		},
	};
}
