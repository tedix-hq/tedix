/**
 * Build the production Worker as separate modules; `split-worker-build.ts`
 * says why. As one 19 MB script, parsing took most of a cold start, so the
 * gateway's grant checks ran past their four seconds after an API deploy.
 * These groups keep the cold path small:
 *
 * - `start`: what the entrypoint evaluates when an isolate starts.
 * - `grant`: what the gateway's grant check loads, and nothing else.
 * - `request`: what other first requests load before their own router.
 * - `shared`: code that at least `SHARED_BY_ENTRIES` entry points need.
 * - `app`: everything else, split by exactly which entry points need it, so a
 *   request loads its own router's code and no other's.
 *
 * Each group is closed over its static imports, so none can pull in a later one.
 */
import { join } from "node:path";
import type { Plugin } from "rolldown";
import {
	buildSplitWorker,
	writeSplitDeployConfig,
} from "../../../scripts/split-worker-build";

const appRoot = join(import.meta.dirname, "..");
const repoRoot = join(appRoot, "../..");
export const WORKER_BUILD_DIR = join(appRoot, "dist/worker");

/**
 * Dynamic imports a cold request makes before its own router. The build fails
 * if a file listed here statically imports anything outside these groups.
 */
const COLD_ENTRIES = {
	/** All that a grant check, the gateway's tightest deadline, loads. */
	grant: [
		"apps/api/src/http/mcp-grant-app.ts",
		"packages/db/src/d1-ledger.ts",
		"packages/db/src/core-store/postgres.ts",
		"packages/db/src/core-store/scope.ts",
		"packages/db/src/queries/migration-inspection.ts",
	],
	/** What other first requests load as well. */
	request: [
		"apps/api/src/worker-app.ts",
		"apps/api/src/http/mcp-session-auth-app.ts",
		"apps/api/src/http/mcp-app-discovery-app.ts",
		"apps/api/src/lib/provider-facts-cache.ts",
		"apps/api/src/rpc/routers/descope-aih-env.ts",
		"apps/api/src/services/agent-review-access.ts",
		"apps/api/src/services/descope-mcp-server-reconcile.ts",
		"packages/db/src/queries/auth-context-cache.ts",
		"packages/db/src/schema-pg/relations.ts",
	],
};
/**
 * `@orpc/openapi` re-exports its document generator beside the metadata reader
 * that every procedure uses. Only the OpenAPI route needs the generator.
 */
const OPENAPI_GENERATOR = /\/@orpc\/openapi\/dist\/openapi-generator/;
const COLD_CHUNKS = new Set([
	"start",
	"rolldown-runtime",
	...Object.keys(COLD_ENTRIES),
]);
/**
 * Whatever this many entry points need, their static imports need as well, so
 * this file never imports an `app` file. Do not merge small `app` files by size
 * instead: merged neighbours import each other, and then the first one a
 * request needs loads about 100 files and 11 MB. The upload is about 1,600
 * files. Others measured that Cloudflare refuses more than 4,999; its docs name
 * no limit.
 */
const SHARED_BY_ENTRIES = 60;

/**
 * A deferred object class must load inside a constructor, so its source uses a
 * synchronous `require()`. Bundled as is, that puts the class and its SDKs into
 * `start`, and every isolate parses them. Here each becomes a module of its own
 * that the runtime loads through the same synchronous call.
 */
const DEFERRED_OBJECTS = join(appRoot, "src/kernel/deferred-objects.ts");
const DEFERRED_REQUIRE = /\brequire\((".\/[^"]+")\)/g;
const DEFERRED_IMPORT = /\bdeferredModule\(import\((["'`])(\.[^"'`]+)\1\)\)/g;

const deferredObjectModules: Plugin = {
	name: "deferred-object-modules",
	transform(code, id) {
		if (id !== DEFERRED_OBJECTS) return;
		// A dynamic import is what gives a module its own chunk.
		return code.replace(DEFERRED_REQUIRE, "deferredModule(import($1))");
	},
	generateBundle(_options, bundle) {
		let found = 0;
		for (const file of Object.values(bundle)) {
			if (file.type !== "chunk") continue;
			const code = file.code.replace(DEFERRED_IMPORT, (_call, _quote, path) => {
				found += 1;
				return `createDeferredRequire(import.meta.url)(${JSON.stringify(path)})`;
			});
			if (code !== file.code)
				file.code = `import { createRequire as createDeferredRequire } from "node:module";\n${code}`;
		}
		if (found !== 3) this.error(`Expected 3 deferred objects, found ${found}`);
	},
};

export async function buildWorker(
	entry = join(appRoot, "src/index.ts"),
	outdir = WORKER_BUILD_DIR,
) {
	const coldModules = new Map<string, Set<string>>();
	const coldGroup = (
		id: string,
		getImports: (id: string) => readonly string[],
	) => {
		for (const [name, entries] of Object.entries(COLD_ENTRIES)) {
			let modules = coldModules.get(name);
			if (!modules) {
				modules = new Set();
				const pending = entries.map((entry) => join(repoRoot, entry));
				for (let next = pending.pop(); next; next = pending.pop()) {
					if (modules.has(next) || OPENAPI_GENERATOR.test(next)) continue;
					modules.add(next);
					pending.push(...getImports(next));
				}
				coldModules.set(name, modules);
			}
			if (modules.has(id)) return name;
		}
		return null;
	};

	return buildSplitWorker({
		appRoot,
		entry,
		outdir,
		plugins: [
			deferredObjectModules,
			{
				name: "cold-entries",
				buildEnd(error) {
					if (error) return;
					for (const entry of Object.values(COLD_ENTRIES).flat())
						if (!this.getModuleInfo(join(repoRoot, entry)))
							this.error(`${entry} is not part of the Worker`);
				},
				generateBundle(_options, output) {
					for (const file of Object.values(output)) {
						if (file.type !== "chunk") continue;
						const shared = file.name === "shared";
						if (!shared && !(file.name in COLD_ENTRIES)) continue;
						const extra = file.imports.filter((path) => {
							const imported = output[path];
							return (
								imported?.type === "chunk" &&
								!COLD_CHUNKS.has(imported.name) &&
								!(shared && imported.name === "shared")
							);
						});
						if (extra.length > 0)
							this.error(`${file.name} imports ${extra.join(", ")}`);
					}
				},
			},
		],
		groups: [
			{ name: "start", tags: ["$initial"], priority: 3 },
			{
				debugName: "cold",
				name: (id, context) =>
					coldGroup(
						id,
						(module) => context.getModuleInfo(module)?.importedIds ?? [],
					),
				priority: 2,
			},
			{ name: "shared", minShareCount: SHARED_BY_ENTRIES, priority: 1 },
			{ name: "app", minShareCount: 2, entriesAware: true, priority: 0 },
		],
	});
}

if (import.meta.main) writeSplitDeployConfig(appRoot, await buildWorker());
