/**
 * Build a runtime project directory from apps/api/wrangler.jsonc.
 * Usage: bun selfhost/make-project.ts <outDir> <coreDatabaseUrl>
 * Keeps only the binding kinds the runtime supports; the bundle is built by wrangler
 * from selfhost/entry.ts and run with no_bundle.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "jsonc-parser";

const [outDir, coreUrl] = process.argv.slice(2);
if (!outDir || !coreUrl) throw new Error("usage: make-project <outDir> <url>");
const src = parse(
	readFileSync(join(import.meta.dir, "../wrangler.jsonc"), "utf8"),
);

function liveClasses(
	migrations: Array<{
		new_sqlite_classes?: string[];
		deleted_classes?: string[];
		renamed_classes?: Array<{ from: string; to: string }>;
	}>,
): Set<string> {
	const live = new Set<string>();
	for (const m of migrations) {
		for (const c of m.new_sqlite_classes ?? []) live.add(c);
		for (const r of m.renamed_classes ?? []) {
			live.delete(r.from);
			live.add(r.to);
		}
		for (const c of m.deleted_classes ?? []) live.delete(c);
	}
	return live;
}

const LOCAL_URL = "http://localhost:9876";

const config = {
	name: "tedix-api-local",
	main: "index.js",
	no_bundle: true,
	compatibility_date: src.compatibility_date,
	compatibility_flags: src.compatibility_flags,
	vars: {
		...src.vars,
		// Overlay placeholders are not URLs; point the public URLs at this node.
		API_URL: LOCAL_URL,
		OS_URL: LOCAL_URL,
		MCP_URL: LOCAL_URL,
		MCP_UI_URL: LOCAL_URL,
		TEDI_DEV_BASE_URL: LOCAL_URL,
		UNTRUSTED_CONTENT_ORIGIN: LOCAL_URL,
		ENVIRONMENT: "development",
		DESCOPE_PROJECT_ID: "local-development-disabled",
		TEDIX_LOCAL_DEMO_ENABLED: "true",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: coreUrl,
	},
	d1_databases: src.d1_databases,
	durable_objects: {
		bindings: src.durable_objects.bindings.filter(
			(b: { script_name?: string }) => !b.script_name,
		),
	},
	// the runtime rejects renamed and deleted classes; keep the net set of classes.
	migrations: [
		{ tag: "local-v1", new_sqlite_classes: [...liveClasses(src.migrations)] },
	],
};
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "wrangler.json"), JSON.stringify(config, null, 2));
