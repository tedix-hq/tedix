#!/usr/bin/env bun

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import {
	buildSelfhostProfile,
	SELFHOST_RUNTIME_VERSION,
	CORE_APP_IDS,
	profileReport,
	rateLimiterConfig,
	rateLimiterEntry,
	euProvidersConfig,
	type CoreAppId,
	type Json,
} from "./selfhost-profile";
import { readWorkerSourceConfig } from "./worker-source-config";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const limiterDir = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../selfhost/rate-limiter",
);
const euProvidersDir = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../selfhost/eu-providers",
);
const reportPath = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../selfhost/profile-report.json",
);

/** The checked-in config each core app is built from. */
const SOURCES: Record<CoreAppId, string> = {
	api: "wrangler.jsonc",
	os: "cloudflare.config.ts",
	"workspace-do": "wrangler.jsonc",
	"tedi-runtime": "wrangler.jsonc",
	mcp: "cloudflare.config.ts",
};

export const GENERATED_CONFIG = "wrangler.selfhost.jsonc";

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index === -1) return undefined;
	const value = args[index + 1];
	if (!value || value.startsWith("--"))
		throw new Error(`${name} requires a value`);
	return value;
}

function write(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

const RUNTIME_TIMEOUT_MS = 120_000;

function runtime(bin: string, args: string[]) {
	const result = spawnSync(bin, args, {
		encoding: "utf8",
		timeout: RUNTIME_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	const command = [bin, ...args].join(" ");
	if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
		throw new Error(
			`${command} timed out after ${RUNTIME_TIMEOUT_MS / 1000} s`,
		);
	if (result.error)
		throw new Error(`${command} failed to start: ${result.error.message}`);
	return result;
}

async function run() {
	const args = process.argv.slice(2);
	const env = option(args, "--env") ?? "production";
	const prefix = option(args, "--prefix");
	const bin = option(args, "--runtime") ?? process.env.SELFHOST_RUNTIME_BIN;
	const check = args.includes("--check");
	const verify = args.includes("--verify");

	const apps = await Promise.all(
		CORE_APP_IDS.map(async (id) => ({
			id,
			dir: `apps/${id}`,
			config: parse(
				await readWorkerSourceConfig(join(root, "apps", id, SOURCES[id]), env),
			) as { [key: string]: Json },
		})),
	);
	const profile = buildSelfhostProfile({
		apps,
		env,
		...(prefix ? { prefix } : {}),
	});
	const report = `${JSON.stringify(profileReport(profile), null, "\t")}\n`;

	if (check) {
		const committed = JSON.parse(readFileSync(reportPath, "utf8"));
		if (JSON.stringify(committed) !== JSON.stringify(JSON.parse(report)))
			throw new Error(
				"selfhost/profile-report.json has drifted; run `bun run --cwd packages/installation-manifest selfhost:profile`",
			);
		console.log("self-host profile report is current");
		return;
	}

	const configs: string[] = [];
	for (const worker of profile.workers) {
		const path = join(root, worker.dir, GENERATED_CONFIG);
		write(path, `${JSON.stringify(worker.config, null, "\t")}\n`);
		configs.push(path);
	}
	if (profile.rateLimiter) {
		const date = String(profile.workers[0]?.config.compatibility_date);
		write(
			join(limiterDir, "entry.generated.ts"),
			rateLimiterEntry(profile.rateLimiter),
		);
		const path = join(limiterDir, GENERATED_CONFIG);
		write(
			path,
			`${JSON.stringify(rateLimiterConfig(profile.rateLimiter, date), null, "\t")}\n`,
		);
		configs.push(path);
	}
	if (profile.euProviders) {
		const date = String(profile.workers[0]?.config.compatibility_date);
		const path = join(euProvidersDir, GENERATED_CONFIG);
		write(
			path,
			`${JSON.stringify(euProvidersConfig(profile.euProviders, date), null, "\t")}\n`,
		);
		configs.push(path);
	}
	write(reportPath, report);
	for (const path of configs) console.log(`wrote ${relative(root, path)}`);

	if (!verify) return;
	if (!bin)
		throw new Error(
			"--verify needs the pinned runtime binary: pass --runtime <path> or set SELFHOST_RUNTIME_BIN",
		);
	const output = runtime(bin, ["--version"]).stdout;
	const version = /^\S+ (\d+\.\d+\.\d+)$/m.exec(output)?.[1];
	if (version !== SELFHOST_RUNTIME_VERSION)
		throw new Error(
			`expected runtime ${SELFHOST_RUNTIME_VERSION}, found ${version ?? "none"}`,
		);
	let failed = 0;
	for (const path of configs) {
		const result = runtime(bin, ["deploy", "--dry-run", path]);
		const ok = result.status === 0;
		if (!ok) failed++;
		console.log(`${ok ? "ok  " : "FAIL"} ${relative(root, path)}`);
		if (!ok) console.log(result.stderr || result.stdout);
	}
	if (failed) throw new Error(`${failed} dry-run(s) failed`);
}

run().catch((error) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
