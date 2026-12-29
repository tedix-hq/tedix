import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MCP_CONFIG =
	"apps/mcp/.cloudflare/output/v1/workers/default/worker.config.json";

const OS_PAGE =
	"apps/os/.cloudflare/output/v1/workers/default/assets/index.html";

/** Files that only exist once everything local Tedix runs is built. */
const BUILDS = [
	"apps/api/.wrangler/local-build/entry.js",
	"apps/workspace-do/.wrangler/local-build/entry.js",
	"apps/tedi-runtime/.wrangler/local-build/entry.js",
	"apps/mcp-ui/.cloudflare/output/v1/workers/default/bundle/entry.mjs",
	MCP_CONFIG,
	OS_PAGE,
];

/**
 * Builds everything local Tedix runs, or keeps an earlier build made from the
 * same inputs. The Mac app ships that build and sets
 * TEDIX_LOCAL_REUSE_BUILDS, so a person's Mac does not build. A checkout
 * always builds: its sources change under the same inputs.
 */
export async function buildLocalApps(options: {
	/** Every value the builds bake in. */
	inputs: Record<string, string>;
	build: () => Promise<void>;
	reuse?: boolean;
	root?: string;
}): Promise<"built" | "reused"> {
	const root = options.root ?? REPO_ROOT;
	const stamp = join(root, ".wrangler/local-apps.json");
	const wanted = JSON.stringify(Object.entries(options.inputs).sort());
	const reuse = options.reuse ?? process.env.TEDIX_LOCAL_REUSE_BUILDS === "1";
	if (
		reuse &&
		existsSync(stamp) &&
		readFileSync(stamp, "utf8") === wanted &&
		BUILDS.every((file) => existsSync(join(root, file)))
	)
		return "reused";
	// A build stopped halfway must not be taken for a finished one.
	rmSync(stamp, { force: true });
	await options.build();
	mkdirSync(dirname(stamp), { recursive: true });
	writeFileSync(stamp, wanted);
	return "built";
}

/**
 * Sets what differs between starts in the finished builds: the bundled
 * Postgres can listen on another port every time, and a person can switch AI
 * on or off.
 */
export function configureLocalApps(options: {
	coreDatabaseUrl: string;
	/** Read by `apps/os/src/lib/local-inference.ts`. */
	aiMode: "" | "local" | "direct" | "gateway";
	root?: string;
}): void {
	const root = options.root ?? REPO_ROOT;
	const gateway = join(root, MCP_CONFIG);
	const config = JSON.parse(readFileSync(gateway, "utf8"));
	config.env.CORE_DATABASE_URL.value = options.coreDatabaseUrl;
	writeFileSync(gateway, JSON.stringify(config));
	const page = join(root, OS_PAGE);
	writeFileSync(
		page,
		readFileSync(page, "utf8").replace(
			/<html(?: data-local-ai="[a-z]*")?/,
			`<html data-local-ai="${options.aiMode}"`,
		),
	);
}
