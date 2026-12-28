import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const workerConfig = (root: string, app: string) =>
	join(
		root,
		"apps",
		app,
		".cloudflare/output/v1/workers/default/worker.config.json",
	);
const stampFile = (root: string) => join(root, ".wrangler/local-screens.json");

/**
 * Builds the MCP gateway and Tedix OS, or keeps an earlier build made from the
 * same inputs. The Mac app ships that build and sets
 * TEDIX_LOCAL_REUSE_SCREENS, so a person's Mac does not build. A checkout
 * always builds: its sources change under the same inputs.
 */
export async function buildLocalScreens(options: {
	/** Every value the builds bake in, apart from the core database address. */
	inputs: Record<string, string>;
	coreDatabaseUrl: string;
	build: () => Promise<void>;
	reuse?: boolean;
	root?: string;
}): Promise<"built" | "reused"> {
	const root = options.root ?? REPO_ROOT;
	const stamp = stampFile(root);
	const wanted = JSON.stringify(Object.entries(options.inputs).sort());
	const reuse = options.reuse ?? process.env.TEDIX_LOCAL_REUSE_SCREENS === "1";
	if (
		reuse &&
		existsSync(stamp) &&
		readFileSync(stamp, "utf8") === wanted &&
		existsSync(workerConfig(root, "mcp")) &&
		existsSync(workerConfig(root, "os"))
	) {
		// The bundled Postgres can listen on another port at every start, and
		// the gateway's build holds its address.
		const file = workerConfig(root, "mcp");
		const config = JSON.parse(readFileSync(file, "utf8"));
		config.env.CORE_DATABASE_URL.value = options.coreDatabaseUrl;
		writeFileSync(file, JSON.stringify(config));
		return "reused";
	}
	// A build stopped halfway must not be taken for a finished one.
	rmSync(stamp, { force: true });
	await options.build();
	mkdirSync(dirname(stamp), { recursive: true });
	writeFileSync(stamp, wanted);
	return "built";
}
