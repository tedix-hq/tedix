/**
 * Build the production Worker as separate modules instead of one script.
 *
 * A new isolate parses every module it loads. As one 19 MB script, that took
 * most of a cold start, so the gateway's grant checks ran past their four
 * seconds after an API deploy. With `new_module_registry` the runtime parses a
 * module only when something imports it, so these groups keep the cold path small:
 *
 * - `start`: what the entrypoint evaluates when an isolate starts.
 * - `grant`: what the gateway's grant check loads, and nothing else.
 * - `request`: what other first requests load before their own router.
 * - `shared`: code that at least `SHARED_BY_ENTRIES` entry points need.
 * - `app`: everything else, split by exactly which entry points need it, so a
 *   request loads its own router's code and no other's.
 *
 * Each group is closed over its static imports, so none can pull in a later
 * one. Only `deploy:production` uses this build; local development, tests
 * and generated types keep `src/index.ts`.
 *
 * It deploys with the config written here, a copy of `wrangler.jsonc` that
 * uploads the built files. `wrangler deploy --no-bundle` alone uploads only the
 * entry file and still succeeds as a dry run.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { type ParseError, parse } from "jsonc-parser";
import { type Plugin, rolldown } from "rolldown";

const appRoot = join(import.meta.dirname, "..");
const repoRoot = join(appRoot, "../..");
export const WORKER_BUILD_DIR = join(appRoot, "dist/worker");

const DEPLOY_CONFIG = join(appRoot, "dist/wrangler.json");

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

const builtins = new Set(builtinModules);
const REQUIRED_BUILTIN = "\0required-builtin:";

/** Node built-ins come from the runtime; a CommonJS `require` gets the default export. */
const runtimeModules: Plugin = {
	name: "runtime-modules",
	resolveId(id, _importer, { kind }) {
		if (id.startsWith("cloudflare:")) return { id, external: true };
		const name = id.replace(/^node:/, "");
		if (!builtins.has(name)) return;
		return kind === "require-call"
			? `${REQUIRED_BUILTIN}${name}`
			: { id: `node:${name}`, external: true };
	},
	load(id) {
		if (!id.startsWith(REQUIRED_BUILTIN)) return;
		const name = JSON.stringify(`node:${id.slice(REQUIRED_BUILTIN.length)}`);
		return {
			code: `import value from ${name}; export { value as default, value as "module.exports" };`,
			moduleType: "js",
		};
	},
};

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

	const bundle = await rolldown({
		cwd: appRoot,
		input: { index: entry },
		platform: "neutral",
		// Many modules are imported both ways; that is not a fault here.
		checks: { ineffectiveDynamicImport: false },
		resolve: {
			// `import` or `require` is added per call; listing one breaks the other.
			conditionNames: ["workerd", "worker", "browser"],
			mainFields: ["browser", "module", "main"],
		},
		transform: {
			target: "es2024",
			define: {
				"process.env.NODE_ENV": '"production"',
				"navigator.userAgent": '"Cloudflare-Workers"',
			},
		},
		plugins: [
			runtimeModules,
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
	});
	rmSync(outdir, { recursive: true, force: true });
	const { output } = await bundle.write({
		dir: outdir,
		format: "esm",
		minify: true,
		keepNames: true,
		entryFileNames: "index.mjs",
		chunkFileNames: "modules/[name]-[hash].mjs",
		// Merged modules still run in import order, and only when imported.
		strictExecutionOrder: true,
		codeSplitting: {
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
		},
	});
	await bundle.close();
	return output.filter((file) => file.type === "chunk");
}

/** `wrangler.jsonc` with its production environment pointed at the build. */
function writeDeployConfig() {
	const errors: ParseError[] = [];
	const config = parse(
		readFileSync(join(appRoot, "wrangler.jsonc"), "utf8"),
		errors,
		{ allowTrailingComma: true },
	);
	if (errors.length > 0 || !config?.env?.production)
		throw new Error("wrangler.jsonc has no readable production environment");
	Object.assign(config.env.production, {
		main: "worker/index.mjs",
		no_bundle: true,
		minify: false,
		rules: [{ type: "ESModule", globs: ["**/*.mjs"] }],
	});
	writeFileSync(DEPLOY_CONFIG, `${JSON.stringify(config, null, "\t")}\n`);
}

if (import.meta.main) {
	const chunks = await buildWorker();
	writeDeployConfig();
	const bytes = chunks.reduce((sum, { code }) => sum + code.length, 0);
	console.log(
		`Built ${chunks.length} modules, ${(bytes / 1e6).toFixed(1)} MB, in ${relative(appRoot, WORKER_BUILD_DIR)}`,
	);
}
