/**
 * Build the production Worker as separate modules instead of one script.
 *
 * A new isolate parses every module it loads. As one 19 MB script, that took
 * most of a cold start, so the gateway's grant checks ran past their four
 * seconds after an API deploy. With `new_module_registry` the runtime parses a
 * module only when something imports it, so three groups keep the cold path small:
 *
 * - `start`: what the entrypoint evaluates when an isolate starts.
 * - `request`: what a first request loads before its own router.
 * - `app`: everything else, merged so the upload stays at a few hundred files.
 *
 * The first two are closed over their static imports, so neither can pull in
 * `app`. Only `deploy:production` uses this build; local development, tests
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
 * Dynamic imports that every request, or a gateway check, makes first. One
 * missing entry costs far more than its own size: `app` files import each
 * other, so the first of them loads about 100 files and 10 MB.
 */
const REQUEST_ENTRIES = new Set([
	"apps/api/src/worker-app.ts",
	"apps/api/src/http/mcp-grant-app.ts",
	"apps/api/src/http/mcp-session-auth-app.ts",
	"apps/api/src/http/mcp-app-discovery-app.ts",
	"apps/api/src/lib/provider-facts-cache.ts",
	"apps/api/src/rpc/routers/descope-aih-env.ts",
	"apps/api/src/services/agent-review-access.ts",
	"apps/api/src/services/descope-mcp-server-reconcile.ts",
	"packages/db/src/d1-ledger.ts",
	"packages/db/src/core-store/postgres.ts",
	"packages/db/src/core-store/scope.ts",
	"packages/db/src/queries/auth-context-cache.ts",
	"packages/db/src/queries/migration-inspection.ts",
]);
/** Smaller shared pieces of `app` join a neighbour. */
const MERGE_BELOW_BYTES = 100_000;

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

export async function buildWorker(
	entry = join(appRoot, "src/index.ts"),
	outdir = WORKER_BUILD_DIR,
) {
	const requestEntries: string[] = [];
	let requestModules: Set<string> | undefined;
	const isRequestModule = (
		id: string,
		getImports: (id: string) => readonly string[],
	) => {
		if (!requestModules) {
			requestModules = new Set();
			const pending = [...requestEntries];
			for (let next = pending.pop(); next; next = pending.pop()) {
				if (requestModules.has(next)) continue;
				requestModules.add(next);
				pending.push(...getImports(next));
			}
		}
		return requestModules.has(id);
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
			{
				name: "request-entries",
				moduleParsed({ id }) {
					if (REQUEST_ENTRIES.has(relative(repoRoot, id)))
						requestEntries.push(id);
				},
				buildEnd(error) {
					if (!error && requestEntries.length !== REQUEST_ENTRIES.size)
						this.error("A REQUEST_ENTRIES path no longer exists");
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
					debugName: "request",
					name: (id, context) =>
						isRequestModule(
							id,
							(module) => context.getModuleInfo(module)?.importedIds ?? [],
						)
							? "request"
							: null,
					priority: 2,
				},
				{
					name: "app",
					minShareCount: 2,
					entriesAware: true,
					entriesAwareMergeThreshold: MERGE_BELOW_BYTES,
					priority: 1,
				},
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
