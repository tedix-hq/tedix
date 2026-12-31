import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LOCAL_API_URL, LOCAL_MCP_UI_URL, LOCAL_MCP_URL } from "./local-ports";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MCP_CONFIG =
	"apps/mcp/.cloudflare/output/v1/workers/default/worker.config.json";

const SKILL_CONFIG =
	"apps/skill-runtime/.cloudflare/output/v1/workers/default/worker.config.json";

const OS_PAGE =
	"apps/os/.cloudflare/output/v1/workers/default/assets/index.html";

/** Files that only exist once everything local Tedix runs is built. */
const BUILDS = [
	"apps/api/.wrangler/local-build/entry.js",
	"apps/workspace-do/.wrangler/local-build/entry.js",
	"apps/tedi-runtime/.wrangler/local-build/entry.js",
	"apps/mcp-ui/.cloudflare/output/v1/workers/default/bundle/entry.mjs",
	MCP_CONFIG,
	SKILL_CONFIG,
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
 * Sets what differs between starts in the finished builds: the ports, and a
 * person can switch AI on or off.
 */
export function configureLocalApps(options: {
	coreDatabaseUrl: string;
	/** The API signs a tedi's gateway credential with it. New at each start. */
	tediKey: string;
	/** Read by `apps/os/src/lib/local-inference.ts`. */
	aiMode: "" | "local" | "direct" | "gateway";
	root?: string;
}): void {
	const root = options.root ?? REPO_ROOT;
	const gateway = join(root, MCP_CONFIG);
	const config = JSON.parse(readFileSync(gateway, "utf8"));
	config.env.CORE_DATABASE_URL.value = options.coreDatabaseUrl;
	// Another program can hold a usual port, and the start then uses others.
	config.env.API_URL.value = LOCAL_API_URL;
	config.env.MCP_URL.value = LOCAL_MCP_URL;
	config.env.MCP_UI_URL.value = LOCAL_MCP_UI_URL;
	config.env.TEDIX_LOCAL_TEDI_KEY = { type: "text", value: options.tediKey };
	writeFileSync(gateway, JSON.stringify(config));
	const skills = join(root, SKILL_CONFIG);
	const skillConfig = JSON.parse(readFileSync(skills, "utf8"));
	skillConfig.env.CORE_DATABASE_URL = {
		type: "text",
		value: options.coreDatabaseUrl,
	};
	skillConfig.env.MCP_URL.value = LOCAL_MCP_URL;
	writeFileSync(skills, JSON.stringify(skillConfig));
	const page = join(root, OS_PAGE);
	writeFileSync(
		page,
		readFileSync(page, "utf8").replace(
			/<html(?: data-local-[a-z-]+="[a-z0-9]*")*/,
			`<html data-local-ai="${options.aiMode}" data-local-mcp-port="${new URL(LOCAL_MCP_URL).port}"`,
		),
	);
	setChatViewsUrl(root, LOCAL_MCP_UI_URL);
}

/** The chat views have their own address written into the files they serve. */
function setChatViewsUrl(root: string, url: string): void {
	const output = join(root, "apps/mcp-ui/.cloudflare/output");
	const record = join(output, "local-urls.json");
	// More than one address: an earlier change was cut off halfway.
	const present: string[] = existsSync(record)
		? JSON.parse(readFileSync(record, "utf8"))
		: ["http://localhost:3001"];
	if (present.every((address) => address === url)) return;
	writeFileSync(record, JSON.stringify([...new Set([...present, url])]));
	for (const entry of readdirSync(output, {
		recursive: true,
		withFileTypes: true,
	})) {
		const file = join(entry.parentPath, entry.name);
		if (!entry.isFile() || file === record) continue;
		if (!/\.(?:m?js|css|html|json)$/.test(entry.name)) continue;
		const text = readFileSync(file, "utf8");
		const changed = present.reduce(
			(result, address) => result.replaceAll(address, url),
			text,
		);
		if (changed !== text) writeFileSync(file, changed);
	}
	writeFileSync(record, JSON.stringify([url]));
}
