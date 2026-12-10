#!/usr/bin/env bun

import { parseArgs } from "node:util";
import { CMS_TEMPLATE_SLUGS } from "../src/template-policy";

type Check = {
	detail: string;
	name: string;
	ok: boolean;
};

const TEMPLATE_PACKAGE = "apps/cms/templates/tedix/package.json";
const MARKETING_TEMPLATE_PACKAGE = "apps/cms/templates/marketing/package.json";
const CMS_RUNTIME_PACKAGE = "apps/cms-runtime/package.json";
const CMS_RUNTIME_ENTRY = "apps/cms-runtime/src/index.ts";
const CMS_RUNTIME_MEDIA = "apps/cms-runtime/src/tenant-media.ts";
const TEMPLATE_CONTENT_URL = "apps/cms/templates/tedix/src/lib/content-url.ts";
const TEMPLATE_ASTRO_CONFIG = "apps/cms/templates/tedix/astro.config.mjs";
// The marketing starter takes its EmDash integration settings from cms.config.mjs.
const MARKETING_ASTRO_CONFIG = "apps/cms/templates/marketing/cms.config.mjs";
const TEMPLATE_DIR = "apps/cms/templates/tedix";
const MARKETING_DIR = "apps/cms/templates/marketing";
const TEMPLATE_DO_SQL_DESCRIPTOR =
	"apps/cms/templates/tedix/src/lib/worker-loader-durable-objects.mjs";
const MARKETING_DO_SQL_DESCRIPTOR =
	"apps/cms/templates/marketing/src/lib/worker-loader-durable-objects.mjs";
const TEMPLATE_DO_SQL_ADAPTER =
	"apps/cms/templates/tedix/src/lib/worker-loader-do-sql-runtime.ts";
const MARKETING_DO_SQL_ADAPTER =
	"apps/cms/templates/marketing/src/lib/worker-loader-do-sql-runtime.ts";
const NETWORK_PLUGIN_RUNTIMES = [
	"apps/cms/templates/tedix/src/plugins/emdash-newsletter/index.ts",
	"apps/cms/templates/tedix/src/plugins/tedix-tedi-bridge/index.ts",
] as const;
const { values } = parseArgs({
	options: {
		help: { default: false, type: "boolean" },
		json: { default: false, type: "boolean" },
	},
	strict: false,
});

if (values.help) {
	console.log(`Usage: bun run cms:emdash-release:validate [--json]

Validates the Tedix CMS Emdash release line:
  - cms-runtime and the standalone tenant starters each pin a matching EmDash package set.
  - each lockfile resolves only its declared release line and each install carries its versioned patches.
`);
	process.exit(0);
}

async function readJson<T>(path: string): Promise<T> {
	return JSON.parse(await Bun.file(path).text()) as T;
}

async function read(path: string): Promise<string> {
	return Bun.file(path).text();
}

function dependencyRange(
	manifest: {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
		peerDependencies?: Record<string, string>;
	},
	name: string,
): string | undefined {
	return (
		manifest.dependencies?.[name] ??
		manifest.peerDependencies?.[name] ??
		manifest.devDependencies?.[name]
	);
}

function resolvedDependencyRange(
	manifest: Parameters<typeof dependencyRange>[0],
	name: string,
	catalog: Record<string, string>,
): string | undefined {
	const declared = dependencyRange(manifest, name);
	return declared === "catalog:" ? catalog[name] : declared;
}

function patchSections(patch: string): Map<string, string> {
	return new Map(
		patch
			.split(/^diff --git /m)
			.slice(1)
			.map((section) => {
				const header = section.slice(0, section.indexOf("\n"));
				return [header, `diff --git ${section}`];
			}),
	);
}

const rootPackage = await readJson<{
	catalog?: Record<string, string>;
	patchedDependencies?: Record<string, string>;
}>("package.json");
const catalog = rootPackage.catalog ?? {};
const cmsRuntimePackage = await readJson<{
	dependencies?: Record<string, string>;
}>(CMS_RUNTIME_PACKAGE);
const runtimeVersion = resolvedDependencyRange(
	cmsRuntimePackage,
	"emdash",
	catalog,
);
const templatePackage = await readJson<{
	dependencies?: Record<string, string>;
	patchedDependencies?: Record<string, string>;
}>(TEMPLATE_PACKAGE);
const marketingTemplatePackage = await readJson<typeof templatePackage>(
	MARKETING_TEMPLATE_PACKAGE,
);
const starterVersion = dependencyRange(templatePackage, "emdash");
const marketingVersion = dependencyRange(marketingTemplatePackage, "emdash");
if (!runtimeVersion || !starterVersion || !marketingVersion) {
	throw new Error("CMS runtime and both starters must declare emdash");
}

function patchFiles(version: string) {
	return {
		[`@emdash-cms/cloudflare@${version}`]: `patches/@emdash-cms/cloudflare@${version}.patch`,
		[`emdash@${version}`]: `patches/emdash@${version}.patch`,
	};
}

function declaresPatches(
	manifest: { patchedDependencies?: Record<string, string> },
	version: string,
) {
	return Object.entries(patchFiles(version)).every(
		([key, path]) => manifest.patchedDependencies?.[key] === path,
	);
}

const [runtimeCloudflareFile, runtimeEmdashFile] = Object.values(
	patchFiles(runtimeVersion),
);
const [starterCloudflareFile, starterEmdashFile] = Object.values(
	patchFiles(starterVersion),
);
const [marketingCloudflareFile, marketingEmdashFile] = Object.values(
	patchFiles(marketingVersion),
);
// The one hunk marketing carries beyond the root emdash patch: it drops the
// deferred prefetchLayoutData() after anonymous HTML responses.
const MARKETING_ONLY_EMDASH_SECTIONS = ["a/dist/astro/middleware.mjs"];

const [
	templateContentUrl,
	templateAstroConfig,
	marketingAstroConfig,
	runtimeCloudflarePatch,
	runtimeEmdashPatch,
	starterCloudflarePatch,
	starterEmdashPatch,
	marketingCanonicalCloudflarePatch,
	marketingCanonicalEmdashPatch,
	templateCloudflarePatch,
	marketingCloudflarePatch,
	templateEmdashPatch,
	marketingEmdashPatch,
	templateDoSqlDescriptor,
	marketingDoSqlDescriptor,
	templateDoSqlAdapter,
	marketingDoSqlAdapter,
	cmsRuntimeEntry,
	cmsRuntimeMedia,
	networkPluginRuntimes,
	lockfile,
	tedixLockfile,
	marketingLockfile,
] = await Promise.all([
	read(TEMPLATE_CONTENT_URL),
	read(TEMPLATE_ASTRO_CONFIG),
	read(MARKETING_ASTRO_CONFIG),
	read(runtimeCloudflareFile),
	read(runtimeEmdashFile),
	read(starterCloudflareFile),
	read(starterEmdashFile),
	read(marketingCloudflareFile),
	read(marketingEmdashFile),
	read(`${TEMPLATE_DIR}/${starterCloudflareFile}`),
	read(`${MARKETING_DIR}/${marketingCloudflareFile}`),
	read(`${TEMPLATE_DIR}/${starterEmdashFile}`),
	read(`${MARKETING_DIR}/${marketingEmdashFile}`),
	read(TEMPLATE_DO_SQL_DESCRIPTOR),
	read(MARKETING_DO_SQL_DESCRIPTOR),
	read(TEMPLATE_DO_SQL_ADAPTER),
	read(MARKETING_DO_SQL_ADAPTER),
	read(CMS_RUNTIME_ENTRY),
	read(CMS_RUNTIME_MEDIA),
	Promise.all(NETWORK_PLUGIN_RUNTIMES.map(read)),
	read("bun.lock"),
	read(`${TEMPLATE_DIR}/bun.lock`),
	read(`${MARKETING_DIR}/bun.lock`),
]);
const corePatchSections = patchSections(marketingCanonicalEmdashPatch);
const marketingPatchSections = patchSections(marketingEmdashPatch);
const releasePackages = [
	"@emdash-cms/admin",
	"@emdash-cms/auth",
	"@emdash-cms/blocks",
	"@emdash-cms/cloudflare",
	"@emdash-cms/gutenberg-to-portable-text",
	"emdash",
];

function checkLockfile(path: string, contents: string, version: string): Check {
	const expected = releasePackages.map((name) => `${name}@${version}`);
	const installed = new Set(
		contents.match(
			/(?:@emdash-cms\/(?:admin|auth|blocks|cloudflare|gutenberg-to-portable-text)|emdash)@\d+\.\d+\.\d+(?:-[\w.]+)?/g,
		) ?? [],
	);
	const missing = expected.filter((pkg) => !installed.has(pkg));
	const stale = [
		...[...installed].filter((pkg) => !expected.includes(pkg)),
		...(contents.match(/@emdash-cms\/plugin-types@0\.(?:0|1|2)\.\d+/g) ?? []),
		...(contents.match(/@emdash-cms\/registry-client@0\.3\.[0-3]/g) ?? []),
	];
	const ok = missing.length === 0 && stale.length === 0;
	return {
		name: `${path} resolves EmDash ${version}`,
		ok,
		detail: ok
			? "All EmDash packages match the declared release."
			: `Missing: ${missing.join(", ") || "none"}. Stale: ${[...new Set(stale)].join(", ") || "none"}.`,
	};
}

function hasCollectionDeletionGuard(
	cloudflarePatch: string,
	corePatch: string,
) {
	return (
		cloudflarePatch.includes("registry_deleted") &&
		cloudflarePatch.includes("checkpoint.toArray().length !== 1") &&
		corePatch.includes('action: "registry"') &&
		corePatch.includes('outcome: "registry_deleted"')
	);
}

const variantChecks = await Promise.all(
	CMS_TEMPLATE_SLUGS.filter(
		(slug) => slug !== "tedix" && slug !== "marketing",
	).map(async (slug): Promise<Check[]> => {
		const directory = `apps/cms/templates/${slug}`;
		const manifest = await readJson<typeof templatePackage>(
			`${directory}/package.json`,
		);
		const version = dependencyRange(manifest, "emdash");
		if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
			return [
				{
					name: `${slug} EmDash package line`,
					ok: false,
					detail: "The starter must pin an exact EmDash release.",
				},
			];
		}

		const patches = await Promise.all(
			Object.values(patchFiles(version)).map(async (path) => {
				const [canonical, bundled] = await Promise.all([
					read(path),
					read(`${directory}/${path}`),
				]);
				return bundled === canonical;
			}),
		);
		const lockPath = `${directory}/bun.lock`;
		return [
			{
				name: `${slug} EmDash package line and patches`,
				ok:
					dependencyRange(manifest, "@emdash-cms/cloudflare") === version &&
					declaresPatches(manifest, version) &&
					patches.every(Boolean),
				detail: `The starter must carry the canonical EmDash ${version} patch pair.`,
			},
			checkLockfile(lockPath, await read(lockPath), version),
		];
	}),
);

const checks: Check[] = [
	...variantChecks.flat(),
	{
		name: "runtime and starter EmDash package lines",
		ok:
			[runtimeVersion, starterVersion, marketingVersion].every((version) =>
				/^\d+\.\d+\.\d+$/.test(version),
			) &&
			resolvedDependencyRange(
				cmsRuntimePackage,
				"@emdash-cms/cloudflare",
				catalog,
			) === runtimeVersion &&
			dependencyRange(templatePackage, "@emdash-cms/cloudflare") ===
				starterVersion &&
			dependencyRange(marketingTemplatePackage, "@emdash-cms/cloudflare") ===
				marketingVersion,
		detail: `The runtime pins EmDash ${runtimeVersion}, the Tedix starter pins ${starterVersion}, and the Marketing starter pins ${marketingVersion}.`,
	},
	{
		name: "tenant DO collection deletion uses the parent guard",
		ok:
			declaresPatches(rootPackage, runtimeVersion) &&
			declaresPatches(templatePackage, starterVersion) &&
			declaresPatches(marketingTemplatePackage, marketingVersion) &&
			templateCloudflarePatch === starterCloudflarePatch &&
			marketingCloudflarePatch === marketingCanonicalCloudflarePatch &&
			templateEmdashPatch === starterEmdashPatch &&
			[...corePatchSections].every(
				([header, section]) => marketingPatchSections.get(header) === section,
			) &&
			[...marketingPatchSections.keys()]
				.filter((header) => !corePatchSections.has(header))
				.every((header) =>
					MARKETING_ONLY_EMDASH_SECTIONS.some((file) =>
						header.startsWith(`${file} `),
					),
				) &&
			hasCollectionDeletionGuard(runtimeCloudflarePatch, runtimeEmdashPatch) &&
			hasCollectionDeletionGuard(starterCloudflarePatch, starterEmdashPatch) &&
			hasCollectionDeletionGuard(
				marketingCloudflarePatch,
				marketingEmdashPatch,
			) &&
			[templateDoSqlDescriptor, marketingDoSqlDescriptor].every((descriptor) =>
				descriptor.includes("supportsCollectionDeletionGuard: true"),
			) &&
			[templateDoSqlAdapter, marketingDoSqlAdapter].every(
				(adapter) =>
					adapter.includes("export function executeCollectionDeletionGuard(") &&
					adapter.includes(
						"getBinding(config).executeCollectionDeletionGuard(input)",
					),
			) &&
			cmsRuntimeEntry.includes(
				"this.stub().executeCollectionDeletionGuardWithRestorePermit(",
			),
		detail:
			"The runtime and both starters must carry the guard for their pinned versions. Marketing may add its layout-prefetch hunk. The parent WorkerEntrypoint delegates to a checkpoint inside the owning DO transaction.",
	},
	checkLockfile("bun.lock", lockfile, runtimeVersion),
	checkLockfile(`${TEMPLATE_DIR}/bun.lock`, tedixLockfile, starterVersion),
	checkLockfile(
		`${MARKETING_DIR}/bun.lock`,
		marketingLockfile,
		marketingVersion,
	),
	{
		name: "tenant template avoids global promise caches",
		ok:
			!templateContentUrl.includes("Map<string, Promise") &&
			templateContentUrl.includes("collectionPatternValueCache"),
		detail:
			"apps/cms/templates/tedix/src/lib/content-url.ts should cache resolved URL pattern values, not in-flight promises.",
	},
	{
		name: "tenant templates use the session-neutral toolbar mode",
		ok:
			templateAstroConfig.includes('toolbar: "client"') &&
			marketingAstroConfig.includes('toolbar: "client"'),
		detail:
			'both tenant templates should use toolbar: "client" so public HTML remains session-neutral; shared parent response caching is currently disabled.',
	},
	{
		name: "custom DO SQL adapter supports cold-start coalescing",
		ok: [templateDoSqlAdapter, marketingDoSqlAdapter].every(
			(adapter) =>
				adapter.includes("export function createCoalescingDialect") &&
				adapter.includes("getSingletonBookmarkSink(config)") &&
				adapter.includes("FLUSH_RECLAIM_MS") &&
				adapter.includes("reclaimStrandedFlush"),
		),
		detail:
			"both tenant templates' Worker Loader DO SQL adapters should export the coalescing dialect, share its singleton bookmark sink, and reclaim cancelled-request flush timers.",
	},
	{
		name: "image transforms inherit upstream quality defaults",
		ok:
			cmsRuntimeMedia.includes("resolveTransformQuality") &&
			cmsRuntimeMedia.includes("effectiveQuality !== undefined"),
		detail:
			"the parent /_image endpoint should use Emdash's format-aware transform quality resolver.",
	},
	{
		name: "plugin network calls remain capability gated",
		ok: networkPluginRuntimes.every(
			(runtime) =>
				runtime.includes("ctx.http.fetch") && !runtime.includes("ctx.fetch("),
		),
		detail:
			"Tedix template plugins should use PluginContext.http.fetch instead of ambient or legacy fetch surfaces.",
	},
];

const ok = checks.every((check) => check.ok);
const result = { checks, ok };

if (values.json) {
	console.log(JSON.stringify(result, null, 2));
} else {
	for (const check of checks) {
		console.log(`${check.ok ? "ok" : "fail"} ${check.name}: ${check.detail}`);
	}
}

if (!ok) process.exit(1);
