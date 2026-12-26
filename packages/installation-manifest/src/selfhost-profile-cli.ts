#!/usr/bin/env bun

import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { get } from "node:http";
import { parseEnv } from "node:util";
import { parse } from "jsonc-parser";
import { renderWorkerdConfig, type SelfhostModule } from "./selfhost-capnp";
import {
	CORE_APP_IDS,
	CORE_APP_PORTS,
	CORE_APP_SOURCE_CONFIGS,
	SELFHOST_WORKERD_REPORTED,
	SELFHOST_WORKERD_SHA256,
	SELFHOST_WORKERD_VERSION,
	VITE_BUILD_OUTPUT,
} from "./selfhost-core-defaults";
import { buildSelfhostProfile } from "./selfhost-profile";
import type {
	Json,
	JsonObject,
	SelfhostProfile,
	SelfhostWorker,
} from "./selfhost-profile-types";
import { readWorkerSourceConfig } from "./worker-source-config";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const reportPath = resolve(here, "../selfhost/profile-report.json");
const defaultOut = resolve(here, "../selfhost/.out");

const HEALTH_TIMEOUT_MS = 90_000;
const PASSWORD_FILE = "postgres-password";

/** Runtime modules Cloudflare has and workerd does not, by specifier. */
const SHIMS: Record<string, string> = {
	"cloudflare:email": "cloudflare-email.js",
};

/** workerd module type by file extension. Source maps and notes are skipped. */
const MODULE_TYPES: Record<string, string> = {
	".js": "esModule",
	".mjs": "esModule",
	".cjs": "commonJsModule",
	".wasm": "wasm",
	".txt": "text",
	".html": "text",
	".sql": "text",
	".bin": "data",
	".json": "json",
};
const SKIPPED_FILES = new Set([".map", ".md"]);

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	if (!value || value.startsWith("--"))
		throw new Error(`${name} requires a value`);
	return value;
}

function write(path: string, text: string, mode?: number) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	if (mode !== undefined) chmodSync(path, mode);
}

function exec(command: string, args: string[], cwd: string) {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(
			`${command} ${args.join(" ")} failed in ${relative(root, cwd) || "."}\n${result.error?.message ?? `${result.stdout}${result.stderr}`}`,
		);
}

function wrangler(args: string[], cwd: string) {
	exec(
		join(root, "node_modules/.bin/wrangler"),
		["deploy", "--dry-run", ...args],
		cwd,
	);
}

/** Bundle one Worker into `target`, the way its own build does. */
function bundle(
	worker: SelfhostWorker,
	env: string,
	target: string,
	assetsTarget: string,
) {
	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	if (worker.id === "eu-providers") {
		const source = `${target}.wrangler.jsonc`;
		write(
			source,
			JSON.stringify({
				name: worker.name,
				main: join(here, "../selfhost/eu-providers/src/index.ts"),
				compatibility_date: worker.compatibilityDate,
				compatibility_flags: worker.compatibilityFlags,
			}),
		);
		wrangler(["--config", source, "--outdir", target], root);
		return;
	}
	const app = join(root, "apps", worker.id);
	if (CORE_APP_SOURCE_CONFIGS[worker.id] === "wrangler.jsonc") {
		wrangler(["--env", env, "--outdir", target], app);
		return;
	}
	exec(
		"bun",
		["run", "build", ...(env === "production" ? [] : ["--mode", env])],
		app,
	);
	const output = join(app, VITE_BUILD_OUTPUT);
	cpSync(join(output, "bundle"), target, { recursive: true });
	if (!worker.assets) return;
	rmSync(assetsTarget, { recursive: true, force: true });
	cpSync(join(output, "assets"), assetsTarget, { recursive: true });
}

/** The files of a bundle, the main module first. */
function modules(directory: string, out: string): SelfhostModule[] {
	const found = readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.flatMap((entry): SelfhostModule[] => {
			const file = join(entry.parentPath, entry.name);
			const extension = extname(entry.name);
			if (SKIPPED_FILES.has(extension)) return [];
			const type = MODULE_TYPES[extension];
			if (!type)
				throw new Error(`${relative(root, file)}: unknown module type`);
			return [
				{ name: relative(directory, file), type, path: relative(out, file) },
			];
		});
	const main = found.find((module) => module.name === "index.js");
	if (!main)
		throw new Error(`${relative(root, directory)}: no index.js main module`);
	return [main, ...found.filter((module) => module !== main)];
}

function optionalText(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Write `config.capnp` and everything it embeds or serves into `out`.
 * workerd needs absolute paths for the directories it serves and stores in;
 * they start with `installDir`, where the machine that runs workerd has `out`.
 */
function generate(
	profile: SelfhostProfile,
	options: {
		out: string;
		installDir: string;
		databaseUrl: string;
		build: boolean;
	},
): { config: string; ports: Record<string, number> } {
	const { out, installDir } = options;
	const url = new URL(options.databaseUrl);
	const name = url.pathname.slice(1);
	if (!url.hostname || !url.username || !url.password || !name)
		throw new Error(
			"the database URL needs a user, a password, a host and a database name",
		);
	write(join(out, PASSWORD_FILE), decodeURIComponent(url.password), 0o600);
	for (const file of Object.values(SHIMS))
		cpSync(join(here, "../selfhost/shims", file), join(out, "shims", file));

	const input: Parameters<typeof renderWorkerdConfig>[0] = {
		profile,
		modules: {},
		database: {
			address: `${url.hostname}:${url.port || "5432"}`,
			name,
			user: decodeURIComponent(url.username),
			passwordFile: PASSWORD_FILE,
		},
		stateDir: join(installDir, "state"),
		assets: {},
		ports: {},
	};
	for (const worker of profile.workers) {
		const target = join(out, "bundles", worker.id);
		const assets = join(out, "assets", worker.id);
		if (options.build) {
			console.log(`bundling ${worker.id}`);
			bundle(worker, profile.env, target, assets);
		}
		input.modules[worker.name] = [
			...modules(target, out),
			...Object.entries(SHIMS).map(([name, file]) => ({
				name,
				type: "esModule",
				path: join("shims", file),
			})),
		];
		if (worker.assets)
			input.assets[worker.name] = {
				directory: join(installDir, "assets", worker.id),
				headers: optionalText(join(assets, "_headers")),
				redirects: optionalText(join(assets, "_redirects")),
				ignore: optionalText(join(assets, ".assetsignore")),
			};
		if (worker.id !== "eu-providers")
			input.ports[worker.name] = CORE_APP_PORTS[worker.id];
	}
	const rendered = renderWorkerdConfig(input);
	for (const directory of rendered.directories)
		mkdirSync(join(out, relative(installDir, directory)), { recursive: true });
	const config = join(out, "config.capnp");
	write(config, rendered.config);
	return { config, ports: input.ports };
}

/** GET over loopback, with the public host name the Worker is served under. */
function ask(
	port: number,
	host: string,
): Promise<{ status: number; body: string }> {
	return new Promise((done, fail) => {
		const request = get(
			{
				host: "127.0.0.1",
				port,
				path: "/health",
				headers: { host },
				timeout: 30_000,
			},
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk) => {
					body += chunk;
				});
				response.on("end", () =>
					done({ status: response.statusCode ?? 0, body }),
				);
			},
		);
		request.on("timeout", () => request.destroy(new Error("timed out")));
		request.on("error", fail);
	});
}

/**
 * Tedix OS serves only the launcher host its build was made for and asks the
 * API about every other one, so its health is asked for under that host.
 */
function publicHost(worker: SelfhostWorker, port: number): string {
	const osUrl = process.env.TEDIX_BUILD_OS_URL;
	return worker.id === "os" && osUrl
		? new URL(osUrl).host
		: `127.0.0.1:${port}`;
}

/** Start the pinned workerd on `config` and ask every Worker for its health. */
async function verify(
	runtime: string,
	config: string,
	profile: SelfhostProfile,
	ports: Record<string, number>,
) {
	const version = spawnSync(runtime, ["--version"], { encoding: "utf8" });
	const reported = version.stdout?.split("\n")[0]?.trim();
	if (reported !== SELFHOST_WORKERD_REPORTED)
		throw new Error(
			`expected ${SELFHOST_WORKERD_REPORTED} (release ${SELFHOST_WORKERD_VERSION}), found ${reported || version.error?.message}`,
		);
	const env = { ...process.env };
	for (const worker of profile.workers)
		for (const name of worker.requiredSecrets)
			env[name] ||= "selfhost-verify-placeholder";
	const server = spawn(runtime, ["serve", "--experimental", config], {
		env,
		stdio: ["ignore", "inherit", "inherit"],
	});
	let exited: number | null = null;
	server.on("exit", (code) => {
		exited = code ?? 1;
	});
	try {
		const deadline = Date.now() + HEALTH_TIMEOUT_MS;
		let failed = 0;
		for (const worker of profile.workers) {
			const port = ports[worker.name];
			if (port === undefined) continue;
			const host = publicHost(worker, port);
			let answer = "no answer";
			let ok = false;
			while (!ok && exited === null && Date.now() < deadline) {
				try {
					const response = await ask(port, host);
					ok = response.status === 200;
					answer = `${response.status} ${response.body.slice(0, 300)}`;
					if (!ok) break;
				} catch (error) {
					answer = error instanceof Error ? error.message : String(error);
					await new Promise((done) => setTimeout(done, 500));
				}
			}
			if (!ok) failed++;
			console.log(
				`${ok ? "ok  " : "FAIL"} ${worker.id} 127.0.0.1:${port}/health (host ${host}) ${answer}`,
			);
		}
		if (exited !== null) throw new Error(`workerd exited with ${exited}`);
		if (failed) throw new Error(`${failed} health check(s) failed`);
	} finally {
		server.kill("SIGTERM");
	}
}

function report(profile: SelfhostProfile): JsonObject {
	return {
		workerdVersion: SELFHOST_WORKERD_VERSION,
		workerdReleaseSha256: SELFHOST_WORKERD_SHA256,
		env: profile.env,
		workers: profile.workers.map((worker) => ({
			id: worker.id,
			service: worker.name,
			requiredSecrets: worker.requiredSecrets,
			optionalSecrets: worker.optionalSecrets,
			unsetVars: worker.unsetVars,
		})),
		droppedBindings: profile.droppedBindings as unknown as Json,
		adjustments: profile.adjustments as unknown as Json,
	};
}

async function run() {
	const args = process.argv.slice(2);
	const env = option(args, "--env") ?? "production";
	const prefix = option(args, "--prefix");
	const varsFile = option(args, "--vars-file");
	const out = resolve(option(args, "--out") ?? defaultOut);
	const installDir = resolve(option(args, "--install-dir") ?? out);
	const databaseUrl =
		option(args, "--database-url") ?? process.env.SELFHOST_DATABASE_URL;
	const runtime = option(args, "--runtime") ?? process.env.SELFHOST_WORKERD_BIN;
	const check = args.includes("--check");
	const config = args.includes("--config");
	const health = args.includes("--verify");

	const apps = await Promise.all(
		CORE_APP_IDS.map(async (id) => ({
			id,
			config: parse(
				await readWorkerSourceConfig(
					join(root, "apps", id, CORE_APP_SOURCE_CONFIGS[id]),
					env,
				),
			) as JsonObject,
		})),
	);
	const options = { apps, env, ...(prefix ? { prefix } : {}) };
	// The committed report never depends on one operator's values.
	const text = `${JSON.stringify(report(buildSelfhostProfile(options)), null, "\t")}\n`;

	if (check) {
		const committed = JSON.parse(readFileSync(reportPath, "utf8"));
		if (JSON.stringify(committed) !== JSON.stringify(JSON.parse(text)))
			throw new Error(
				"selfhost/profile-report.json has drifted; run `bun run --cwd packages/installation-manifest selfhost:profile`",
			);
		console.log("self-host profile report is current");
		return;
	}
	write(reportPath, text);
	console.log(`wrote ${relative(root, reportPath)}`);
	if (!config && !health) return;

	if (!databaseUrl)
		throw new Error(
			"pass --database-url <postgres URL> or set SELFHOST_DATABASE_URL",
		);
	if (health && installDir !== out)
		throw new Error("--verify runs here, so it cannot take --install-dir");
	if (health && !runtime)
		throw new Error(
			"--verify needs the pinned workerd: pass --runtime <path> or set SELFHOST_WORKERD_BIN",
		);
	const vars = varsFile
		? (parseEnv(readFileSync(varsFile, "utf8")) as Record<string, string>)
		: {};
	const profile = buildSelfhostProfile({ ...options, vars });
	const generated = generate(profile, {
		out,
		installDir,
		databaseUrl,
		build: !args.includes("--no-build"),
	});
	console.log(`wrote ${generated.config}`);
	if (health && runtime)
		await verify(runtime, generated.config, profile, generated.ports);
}

run().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
