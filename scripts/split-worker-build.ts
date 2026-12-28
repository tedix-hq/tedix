/**
 * Build a production Worker as separate modules instead of one script.
 *
 * A new isolate parses every module of a single script before it can answer.
 * With the `new_module_registry` flag the runtime parses a module only when
 * something imports it, so a Worker split this way starts on its start-up code
 * alone. Only `deploy:production` uses this; local development, tests and
 * generated types keep each app's `src/index.ts`.
 *
 * Wrangler then uploads the built files as they are, from a copy of the app's
 * `wrangler.jsonc` that points at them. `wrangler deploy --no-bundle` alone
 * uploads only the entry file and still succeeds as a dry run.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { type ParseError, parse } from "jsonc-parser";
import { type OutputOptions, type Plugin, rolldown } from "rolldown";

const builtins = new Set(builtinModules);
const REQUIRED_BUILTIN = "\0required-builtin:";

/** Node built-ins come from the runtime; a CommonJS `require` gets the default export. */
const runtimeModules: Plugin = {
	name: "runtime-modules",
	resolveId(id, _importer, { kind }) {
		if (id.startsWith("cloudflare:")) return { id, external: true };
		const name = id.replace(/^node:/, "");
		// Bun does not list every `node:` module the Workers runtime has.
		if (name === id && !builtins.has(name)) return;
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

type CodeSplitting = Exclude<
	NonNullable<OutputOptions["codeSplitting"]>,
	boolean
>;

export async function buildSplitWorker(options: {
	appRoot: string;
	entry: string;
	outdir: string;
	plugins?: Plugin[];
	groups: NonNullable<CodeSplitting["groups"]>;
}) {
	const bundle = await rolldown({
		cwd: options.appRoot,
		input: { index: options.entry },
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
		plugins: [runtimeModules, ...(options.plugins ?? [])],
	});
	rmSync(options.outdir, { recursive: true, force: true });
	const { output } = await bundle.write({
		dir: options.outdir,
		format: "esm",
		minify: true,
		keepNames: true,
		entryFileNames: "index.mjs",
		chunkFileNames: "modules/[name]-[hash].mjs",
		// Merged modules still run in import order, and only when imported.
		strictExecutionOrder: true,
		codeSplitting: { groups: options.groups },
	});
	await bundle.close();
	return output.filter((file) => file.type === "chunk");
}

/**
 * Write `dist/wrangler.json`: the app's `wrangler.jsonc` with its production
 * environment pointed at the build in `dist/worker`.
 */
export function writeSplitDeployConfig(
	appRoot: string,
	chunks: readonly { code: string }[],
) {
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
	const outdir = join(appRoot, "dist/worker");
	writeFileSync(
		join(appRoot, "dist/wrangler.json"),
		`${JSON.stringify(config, null, "\t")}\n`,
	);
	const bytes = chunks.reduce((sum, { code }) => sum + code.length, 0);
	console.log(
		`Built ${chunks.length} modules, ${(bytes / 1e6).toFixed(1)} MB, in ${relative(appRoot, outdir)}`,
	);
}
