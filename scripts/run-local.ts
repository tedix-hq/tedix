#!/usr/bin/env bun

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LOCAL_OS_BUILD_SENTINELS } from "../apps/os/dev/build-config";
import { getApiClient } from "@tedix/api-client/client";
import type { ApiContract } from "@tedix/api-contract/contracts/api";
import {
	localModelConfig,
	type LocalModelEnv,
} from "@tedix/api-contract/schemas/local-model";
import {
	assertLocalCorePostgresPossible,
	installLocalCoreSchema,
	LOCAL_CORE_DATABASE_URL_ENV,
	type LocalCorePostgres,
	localCoreDatabaseUrl,
	removeLocalCorePostgres,
	startLocalCorePostgres,
} from "./lib/local-core-postgres";
import { buildLocalScreens } from "./lib/local-screens";

export const LOCAL_API_URL = `http://localhost:${process.env.TEDIX_LOCAL_API_PORT || "8790"}`;
export const LOCAL_OS_URL = `http://localhost:${process.env.TEDIX_LOCAL_OS_PORT || "3030"}`;
export const LOCAL_MCP_URL = `http://localhost:${process.env.TEDIX_LOCAL_MCP_PORT || "3000"}`;
const LOCAL_LOOPBACK_MESSAGE =
	"✓ Every server answers on this machine only (loopback).";
const READY_TIMEOUT_MS = 120_000;

export const RUN_LOCAL_HELP = `Usage: bun run-local [options]

Start Tedix OS with isolated, persistent local data and a local owner identity.
No Tedix account or cloud credentials are required for the default offline mode.
Requires Bun and genuine Node.js 22.23.4+, 24.22+, or 26.12+ on PATH (within those majors),
and a running Docker: the core store is a local PostgreSQL 17 server, one
container and volume per state directory. Without Docker, set
TEDIX_LOCAL_POSTGRES_DIR to a PostgreSQL 17 installation (the folder that holds
bin/postgres) to run it from there, with its data in the state directory, or
TEDIX_LOCAL_CORE_DATABASE_URL to use a loopback Postgres you run yourself.

  --inference                       Enable paid Workers AI using your Wrangler login
  --workers-ai-account=<account-id>  Explicit 32-character Cloudflare billing account
  --inference=workers-ai            Explicit spelling of --inference
  --inference=local                 Use an OpenAI-compatible server on this computer
  --demo                            Seed a fictional sample company, sending off, in a separate directory
  --smoke                           Run bounded validation with temporary state
  --restart-smoke                   Validate persistence across two offline boots
  --ai-routing=auto|direct|gateway  Default: auto; check for the default gateway, or use Workers AI directly
  --ai-gateway=<id>                 Use a specific gateway (implies --ai-routing=gateway)
  --no-install                      Skip installing locked dependencies
  --verbose                         Stream every server log to this terminal
  --help                            Print this help without starting anything

Concurrent local stacks: set TEDIX_LOCAL_API_PORT, TEDIX_LOCAL_OS_PORT and
TEDIX_LOCAL_MCP_PORT to unused ports (defaults: 8790, 3030, 3000).
Worker inspectors automatically use free ports, including OS and MCP.
Use separate checkouts for separate state, service registries and build output.
Stop each stack with Ctrl+C in its terminal.

For local AI, set TEDIX_LOCAL_MODEL_BASE_URL (for example, http://127.0.0.1:11434/v1)
and TEDIX_LOCAL_MODEL_IDS (comma-separated, first is the default), then run
bun run-local --inference=local. Set TEDIX_LOCAL_MODEL_API_KEY only if needed.
For Workers AI: bunx wrangler login, then bunx wrangler whoami to find your account ID.
Example: bun run-local --inference --workers-ai-account=<account-id>
Only model calls are remote and billable; application data stays local.
Normal state: .wrangler/run-local; demo state: .wrangler/run-local-demo.
`;

export type LocalInferenceBackend = "workers-ai" | "local";

export function assertSupportedNodeRuntime(runtime: unknown): void {
	if (
		typeof runtime !== "object" ||
		runtime === null ||
		!("node" in runtime) ||
		typeof runtime.node !== "string" ||
		!("bun" in runtime) ||
		runtime.bun !== null ||
		!Bun.semver.satisfies(runtime.node, "^22.23.4 || ^24.22.0 || ^26.12.0")
	) {
		throw new Error(
			"Tedix needs Node.js 22.23.4+, 24.22+ or 26.12+ (within those majors). Run `node --version` to see yours: it must be real Node.js, not Bun standing in for it. Install a supported version, then rerun.",
		);
	}
}

function assertNodeAvailable(): void {
	const result = spawnSync(
		"node",
		[
			"-p",
			"JSON.stringify({ node: process.versions.node, bun: process.versions.bun ?? null })",
		],
		{
			encoding: "utf8",
			timeout: 5000,
		},
	);
	let runtime: unknown = null;
	if (!result.error && result.status === 0) {
		try {
			runtime = JSON.parse(result.stdout);
		} catch {
			/* Invalid runtime output fails the same prerequisite check. */
		}
	}
	assertSupportedNodeRuntime(runtime);
}

/**
 * macOS guests of Apple's Virtualization framework (Tart, UTM) report no
 * per-thread JIT write protection (pthread_jit_write_protect_supported_np is
 * 0), so workerd's V8 aborts with "Failed to reserve virtual memory for
 * CodeRange" before any Worker starts, whatever the guest's memory. Apple
 * silicon Macs themselves support it. In a VM the local Workers run without
 * JIT: slower, and without WebAssembly. An explicit MINIFLARE_WORKERD_V8_FLAGS
 * value wins.
 */
function workerdV8FlagsForThisMac(): string | null {
	if (process.platform !== "darwin" || process.arch !== "arm64") return null;
	if (process.env.MINIFLARE_WORKERD_V8_FLAGS?.trim()) return null;
	const vm = spawnSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
		encoding: "utf8",
		timeout: 5000,
	});
	return vm.stdout?.trim() === "1" ? "--jitless" : null;
}

export interface RunLocalOptions {
	install: boolean;
	smoke: boolean;
	inference: LocalInferenceBackend | null;
	workersAiAccountId: string | null;
	aiGatewayId: string | null;
	aiRouting: "auto" | "direct" | "gateway" | null;
	restartSmoke: boolean;
	demo: boolean;
	verbose: boolean;
	localModel?: { baseUrl: string; ids: string[] };
}

export function parseRunLocalOptions(
	arguments_: string[],
	env: LocalModelEnv = process.env as LocalModelEnv,
): RunLocalOptions {
	const exactOptions = new Set([
		"--no-install",
		"--smoke",
		"--inference",
		"--restart-smoke",
		"--demo",
		"--verbose",
		"--build-screens",
	]);
	const unknown = arguments_.filter(
		(argument) =>
			!exactOptions.has(argument) &&
			!argument.startsWith("--inference=") &&
			!argument.startsWith("--workers-ai-account=") &&
			!argument.startsWith("--ai-routing=") &&
			!argument.startsWith("--ai-gateway="),
	);
	if (unknown.length > 0) {
		throw new Error(`Unknown option: ${unknown.join(", ")}`);
	}
	const inferenceArguments = arguments_.filter(
		(argument) =>
			argument === "--inference" || argument.startsWith("--inference="),
	);
	if (inferenceArguments.length > 1) {
		throw new Error("Choose exactly one inference backend");
	}
	const inferenceArgument = inferenceArguments[0];
	const inferenceValue =
		inferenceArgument === "--inference"
			? "workers-ai"
			: inferenceArgument?.slice("--inference=".length);
	if (
		inferenceValue !== undefined &&
		inferenceValue !== "workers-ai" &&
		inferenceValue !== "local"
	) {
		throw new Error(
			`Unknown inference backend: ${inferenceValue || "(empty)"}. Choose local or workers-ai`,
		);
	}
	const local =
		inferenceValue === "local"
			? localModelConfig({
					...env,
					ENVIRONMENT: "development",
					TEDIX_LOCAL_DEMO_ENABLED: "true",
					TEDIX_LOCAL_INFERENCE_BACKEND: inferenceValue,
				})
			: null;
	if (inferenceValue === "local" && !local)
		throw new Error(
			"--inference=local requires a loopback TEDIX_LOCAL_MODEL_BASE_URL and comma-separated TEDIX_LOCAL_MODEL_IDS",
		);
	const accountArguments = arguments_.filter((argument) =>
		argument.startsWith("--workers-ai-account="),
	);
	if (accountArguments.length > 1) {
		throw new Error("Specify --workers-ai-account exactly once");
	}
	const workersAiAccountId =
		accountArguments[0]?.slice("--workers-ai-account=".length) ?? null;
	if (inferenceValue === "workers-ai") {
		if (!workersAiAccountId || !/^[a-f\d]{32}$/i.test(workersAiAccountId)) {
			throw new Error(
				"--inference requires --workers-ai-account=<32-character Cloudflare account id>. Run bunx wrangler login and bunx wrangler whoami first",
			);
		}
	} else if (workersAiAccountId !== null) {
		throw new Error(
			"--workers-ai-account is valid only with --inference=workers-ai",
		);
	}
	const gatewayArguments = arguments_.filter((arg) =>
		arg.startsWith("--ai-gateway="),
	);
	const aiGatewayId =
		gatewayArguments[0]?.slice("--ai-gateway=".length) ?? null;
	if (
		gatewayArguments.length > 1 ||
		(aiGatewayId !== null &&
			(inferenceValue !== "workers-ai" ||
				!/^[a-z0-9][a-z0-9-]{0,63}$/.test(aiGatewayId)))
	) {
		throw new Error(
			"--ai-gateway requires Workers AI inference and a gateway ID of 1–64 lowercase letters, digits or hyphens",
		);
	}
	const routingArguments = arguments_.filter((arg) =>
		arg.startsWith("--ai-routing="),
	);
	const aiRouting =
		routingArguments[0]?.slice("--ai-routing=".length) ??
		(aiGatewayId ? "gateway" : inferenceValue === "workers-ai" ? "auto" : null);
	if (
		aiRouting !== null &&
		aiRouting !== "auto" &&
		aiRouting !== "direct" &&
		aiRouting !== "gateway"
	) {
		throw new Error("--ai-routing must be auto, direct, or gateway");
	}
	if (
		routingArguments.length > 1 ||
		(aiRouting !== null &&
			(inferenceValue !== "workers-ai" ||
				(aiRouting === "gateway") !== (aiGatewayId !== null)))
	) {
		throw new Error(
			"--ai-routing requires --inference and one of auto, direct, or gateway. Supply --ai-gateway only with gateway routing.",
		);
	}
	const options: RunLocalOptions = {
		install: !arguments_.includes("--no-install"),
		smoke: arguments_.includes("--smoke"),
		inference: (inferenceValue ?? null) as LocalInferenceBackend | null,
		workersAiAccountId,
		aiGatewayId,
		aiRouting,
		restartSmoke: arguments_.includes("--restart-smoke"),
		demo: arguments_.includes("--demo"),
		verbose: arguments_.includes("--verbose"),
		...(local
			? { localModel: { baseUrl: local.baseUrl, ids: local.ids } }
			: {}),
	};
	if (
		options.restartSmoke &&
		(options.smoke || options.inference !== null || options.demo)
	) {
		throw new Error(
			"--restart-smoke runs its own two boots; do not combine it with --smoke, --inference, or --demo",
		);
	}
	return options;
}

function hasDefaultAiGateway(accountId: string): boolean {
	return (
		spawnSync("cf", ["ai-gateway", "gateways", "get", "default", "--quiet"], {
			env: {
				...process.env,
				CLOUDFLARE_ACCOUNT_ID: accountId,
				CLOUDFLARE_SEND_METRICS: "false",
				CI: "1",
			},
			stdio: "ignore",
			timeout: 5000,
		}).status === 0
	);
}

export function localInferenceEnvironment(
	options: RunLocalOptions,
	defaultGatewayAvailable = hasDefaultAiGateway,
): Record<string, string> {
	let gateway = options.aiGatewayId ?? "";
	if (
		options.aiRouting === "auto" &&
		options.workersAiAccountId &&
		defaultGatewayAvailable(options.workersAiAccountId)
	) {
		gateway = "default";
	}
	return {
		TEDIX_LOCAL_INFERENCE_ENABLED: options.inference ? "true" : "false",
		TEDIX_LOCAL_INFERENCE_BACKEND: options.inference ?? "",
		TEDIX_LOCAL_WORKERS_AI_ACCOUNT_ID: options.workersAiAccountId ?? "",
		TEDIX_LOCAL_AI_GATEWAY_ID: gateway,
		TEDIX_LOCAL_WORKERS_AI_ROUTE:
			options.inference === "workers-ai"
				? gateway
					? "gateway"
					: "direct"
				: "",
		...(options.localModel
			? {
					TEDIX_LOCAL_MODEL_BASE_URL: options.localModel.baseUrl,
					TEDIX_LOCAL_MODEL_IDS: options.localModel.ids.join(","),
				}
			: {}),
	};
}

export function defaultLocalRunState(
	demo: boolean,
	cwd = process.cwd(),
): string {
	return resolve(
		cwd,
		demo ? ".wrangler/run-local-demo" : ".wrangler/run-local",
	);
}

function run(
	command: string,
	arguments_: string[],
	inheritOutput = false,
	environment: Record<string, string> = {},
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, arguments_, {
			stdio: inheritOutput ? "inherit" : ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...environment },
		});
		let output = "";
		const capture = (chunk: Buffer) => {
			output = `${output}${chunk.toString()}`.slice(-64_000);
		};
		child.stdout?.on("data", capture);
		child.stderr?.on("data", capture);
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else
				reject(
					new Error(
						`${command} exited with ${code ?? signal ?? "unknown"}${output ? `\n${output.trim()}` : ""}`,
					),
				);
		});
	});
}

async function isApiReady(signal: AbortSignal): Promise<boolean> {
	try {
		const response = await fetch(`${LOCAL_API_URL}/health`, { signal });
		if (!response.ok) return false;
		const body = (await response.json()) as Record<string, unknown>;
		return body.status === "ok" && body.service === "api";
	} catch {
		return false;
	}
}

async function isMcpReady(signal: AbortSignal): Promise<boolean> {
	try {
		const response = await fetch(`${LOCAL_MCP_URL}/health`, { signal });
		if (!response.ok) return false;
		const body = (await response.json()) as Record<string, unknown>;
		return body.status === "ok" && body.service === "mcp";
	} catch {
		return false;
	}
}

async function isOsReady(signal: AbortSignal): Promise<boolean> {
	try {
		const response = await fetch(LOCAL_OS_URL, { signal });
		return (
			response.ok && (await response.text()).includes("<title>Tedix OS</title>")
		);
	} catch {
		return false;
	}
}

export type LocalPortProbe = (port: number) => Promise<boolean>;

function isPortInUse(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection({ host: "localhost", port });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
	});
}

export async function assertLauncherPortsAvailable(
	portProbe: LocalPortProbe = isPortInUse,
): Promise<void> {
	const ports: Array<readonly [string, string]> = [
		["Tedix API", LOCAL_API_URL],
		["Tedix MCP gateway", LOCAL_MCP_URL],
		["Tedix OS", LOCAL_OS_URL],
	];
	for (const [label, url] of ports) {
		const port = Number(new URL(url).port);
		if (await portProbe(port)) {
			throw new Error(
				`${label} port ${port} is already in use. If another Tedix terminal is running, stop it with Ctrl+C, then rerun this command. To find the listener: lsof -nP -iTCP:${port} -sTCP:LISTEN.`,
			);
		}
	}
}

const DEMO_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Empties a demo state directory but keeps any D1 file an old version left. */
export function removeDemoState(statePath: string): void {
	const d1 = join(statePath, "v3/d1");
	const kept = `${resolve(statePath)}.d1-kept`;
	if (existsSync(d1)) renameSync(d1, kept);
	rmSync(statePath, { recursive: true, force: true });
	if (!existsSync(kept)) return;
	mkdirSync(join(statePath, "v3"), { recursive: true });
	renameSync(kept, d1);
}

async function waitUntilReady(
	isReady: (signal: AbortSignal) => Promise<boolean>,
	timeoutMs: number,
	label: string | (() => string),
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const signal = AbortSignal.timeout(
			Math.max(1, Math.min(5000, deadline - Date.now())),
		);
		if (await isReady(signal)) return;
		await Bun.sleep(Math.max(0, Math.min(500, deadline - Date.now())));
	}
	throw new Error(
		`${typeof label === "string" ? label : label()} did not become ready within ${timeoutMs}ms`,
	);
}

export function waitForLocalApi(timeoutMs = READY_TIMEOUT_MS): Promise<void> {
	return waitUntilReady(isApiReady, timeoutMs, "The local API");
}

export function waitForLocalMcp(timeoutMs = READY_TIMEOUT_MS): Promise<void> {
	return waitUntilReady(isMcpReady, timeoutMs, "The local MCP gateway");
}

export function waitForLocalWorkspaceStorage(
	timeoutMs = READY_TIMEOUT_MS,
	client = getApiClient<ApiContract>(`${LOCAL_OS_URL}/api`),
): Promise<void> {
	return waitUntilReady(
		async (signal) => {
			try {
				// Read whichever workspace is listed first: any sample workspace
				// can be renamed, archived or deleted between demo starts. With
				// none left there is no storage to read.
				const { items } = await client.osWorkspaces.workspaces.list(
					{ limit: 1 },
					{ signal },
				);
				if (!items[0]) return true;
				// An empty output list is also a valid read. Without workspaceId,
				// outputs.list reads only the core index, not the workspace
				// storage binding that the acceptance script needs.
				await client.osWorkspaces.outputs.list(
					{ workspaceId: items[0].id, limit: 1 },
					{ signal },
				);
				return true;
			} catch {
				return false;
			}
		},
		timeoutMs,
		"The API connection to local workspace storage",
	);
}

export function waitForLocalDemo(timeoutMs = READY_TIMEOUT_MS): Promise<void> {
	// The API has already booted alone. Probe the running services together
	// so a slow gateway cannot consume the OS check's entire five seconds.
	const checks = {
		API: isApiReady,
		"MCP gateway": isMcpReady,
		"Tedix OS": isOsReady,
	};
	let pending: string[] = [];
	return waitUntilReady(
		async (signal) => {
			const results = await Promise.all(
				Object.entries(checks).map(async ([name, check]) => ({
					name,
					ready: await check(signal),
				})),
			);
			const missing = results
				.filter((result) => !result.ready)
				.map((result) => result.name);
			// A shortened final probe can time out even for healthy services.
			if (!signal.aborted || !pending.length) pending = missing;
			return missing.length === 0;
		},
		timeoutMs,
		() =>
			pending.length ? `Local Tedix (${pending.join(", ")})` : "Local Tedix",
	);
}

/**
 * The servers start in two stages over one persistence directory.
 *
 * Every local Workers runtime opens the shared Miniflare metadata databases
 * under `v3/{cache,d1,kv,r2,observability}` (and the API and MCP gateway both
 * open `v3/ratelimit`) while it boots. When several runtimes create or recover
 * the same SQLite write-ahead log at once, the loser fails fatally with
 * SQLITE_BUSY_RECOVERY. The API owns the shared D1 state, so it boots alone;
 * the MCP gateway, Tedix OS and workspace storage start only once the API is
 * healthy, when those databases are already open and need no recovery.
 * Workspace storage holds each workspace's files; without it file lists fail.
 * Its process also runs the tedi runtime, which hosts workspace app server
 * code and answers a picked tedi's workspace chat turns.
 * The MCP gateway renders chat views with the view renderer on port 3001.
 */
export const LOCAL_STACK_STAGES = [
	["@tedix/api"],
	["@tedix/mcp", "@tedix/os", "@tedix/workspace-do", "@tedix/mcp-ui"],
] as const;

export function localStackStageCommand(packages: readonly string[]): string[] {
	return [
		"vp",
		"run",
		...(packages.length > 1 ? ["--parallel"] : []),
		...packages.flatMap((name) => ["--filter", name]),
		"dev:local-launcher",
	];
}

function stopProcessGroup(child: ChildProcess): void {
	if (!child.pid || child.exitCode !== null) return;
	const processGroup = -child.pid;
	try {
		process.kill(processGroup, "SIGTERM");
	} catch {
		child.kill("SIGTERM");
	}
	setTimeout(() => {
		if (child.exitCode !== null) return;
		try {
			process.kill(processGroup, "SIGKILL");
		} catch {
			child.kill("SIGKILL");
		}
	}, 2_000);
}

function buildScreens(
	options: RunLocalOptions,
	inferenceEnvironment: Record<string, string>,
	localEnvironment: Record<string, string>,
): Promise<"built" | "reused"> {
	const osEnvironment = {
		...inferenceEnvironment,
		CI: "1",
		TEDIX_BUILD_API_URL: `${LOCAL_OS_URL}/api`,
		TEDIX_BUILD_DESCOPE_PROJECT_ID: LOCAL_OS_BUILD_SENTINELS.DESCOPE_PROJECT_ID,
		TEDIX_BUILD_DESCOPE_BASE_URL: LOCAL_OS_BUILD_SENTINELS.DESCOPE_BASE_URL,
		TEDIX_BUILD_LOCAL_DEMO_ENABLED: "true",
		TEDIX_BUILD_SAMPLE_DATA: options.demo ? "true" : "false",
		TEDIX_BUILD_LOCAL_FIRST_RUN_ENABLED: options.demo ? "false" : "true",
		TEDIX_BUILD_LOCAL_INFERENCE_ENABLED: options.inference ? "true" : "false",
	};
	return buildLocalScreens({
		// Account, gateway and model names stay out of both builds.
		inputs: Object.fromEntries(
			Object.entries({
				...osEnvironment,
				LOCAL_MCP_URL,
				TEDIX_BUILD_SHA: process.env.TEDIX_BUILD_SHA ?? "",
			}).filter(
				([name]) =>
					!/(ACCOUNT_ID|GATEWAY_ID|MODEL_BASE_URL|MODEL_IDS)$/.test(name),
			),
		),
		coreDatabaseUrl: localEnvironment[LOCAL_CORE_DATABASE_URL_ENV]!,
		build: async () => {
			console.log("→ Building the Tedix OS Worker and assets");
			// Build the gateway before starting the services. On a clean Mac,
			// Vite's dev dependency scan can consume the whole readiness window.
			// Both builds use isolated development bindings, including the local
			// core store.
			await run(
				"bunx",
				["vp", "run", "--filter", "@tedix/mcp", "build:local"],
				false,
				localEnvironment,
			);
			await run(
				"bunx",
				["vp", "run", "--filter", "@tedix/os", "build:local"],
				false,
				osEnvironment,
			);
		},
	});
}

async function main(): Promise<void> {
	if (process.argv.slice(2).includes("--help")) {
		console.log(RUN_LOCAL_HELP);
		return;
	}
	const options = parseRunLocalOptions(process.argv.slice(2));
	try {
		assertNodeAvailable();
		// The Mac app's build step starts no database.
		if (!process.argv.includes("--build-screens"))
			assertLocalCorePostgresPossible();
	} catch (error) {
		// Something to install or start, not a fault: no code trace.
		console.error(`\n${(error as Error).message}\n`);
		process.exit(1);
	}
	const v8Flags = workerdV8FlagsForThisMac();
	if (v8Flags) {
		// Every Wrangler and Vite child inherits this; Miniflare passes it to workerd.
		process.env.MINIFLARE_WORKERD_V8_FLAGS = v8Flags;
		console.log(
			"→ This Mac is a virtual machine without JIT support; local Workers run without JIT (slower, no WebAssembly)",
		);
	}
	// Local Tedix talks to no third party at startup. Wrangler's banner looks up
	// its newest version on registry.npmjs.org, and Miniflare fetches request.cf
	// from workers.cloudflare.com. Every Wrangler and Vite child inherits these;
	// an explicit value in the environment still wins.
	process.env.WRANGLER_HIDE_BANNER ??= "true";
	process.env.CLOUDFLARE_CF_FETCH_ENABLED ??= "false";
	// CLI selection is authoritative. These explicit disabled/empty values mask
	// stale ambient exports for every child, including the restart smoke.
	const inferenceEnvironment = localInferenceEnvironment(options);
	// The Mac app's packaging: build what a first start would, and stop. Each
	// start replaces the database address with its own.
	if (process.argv.includes("--build-screens")) {
		await buildScreens(options, inferenceEnvironment, {
			...inferenceEnvironment,
			[LOCAL_CORE_DATABASE_URL_ENV]: "postgres://postgres@127.0.0.1:9/tedix",
		});
		return;
	}

	console.log(
		options.demo
			? "\n  Tedix local seeded demo\n"
			: "\n  Start your local Tedix OS\n",
	);
	await assertLauncherPortsAvailable();
	if (options.install) {
		console.log("→ Installing exact dependencies");
		await run(
			"bun",
			["install", "--frozen-lockfile"],
			false,
			inferenceEnvironment,
		);
	}
	if (options.restartSmoke) {
		await run(
			"bun",
			["scripts/local-restart-smoke.ts"],
			true,
			inferenceEnvironment,
		);
		return;
	}
	const explicitState = process.env.TEDIX_LOCAL_PERSIST_TO?.trim();
	const temporarySmokeState =
		options.smoke && !explicitState
			? mkdtempSync(join(tmpdir(), "tedix-run-local-smoke-"))
			: null;
	const statePath =
		explicitState ?? temporarySmokeState ?? defaultLocalRunState(options.demo);
	// The sample company is dated relative to when it was seeded, so a demo
	// state older than a week is rebuilt (the default directory only).
	if (
		options.demo &&
		!explicitState &&
		!temporarySmokeState &&
		existsSync(statePath) &&
		Date.now() - statSync(statePath).birthtimeMs > DEMO_STATE_MAX_AGE_MS
	) {
		console.log("→ Rebuilding the sample company (older than a week)");
		removeLocalCorePostgres(statePath);
		removeDemoState(statePath);
	}
	// The core store runs on Postgres, as in production: one server per state
	// directory, or a loopback server you name.
	let corePostgres: LocalCorePostgres | null = null;
	// Runs on every exit, failures included. A stopped server keeps its data
	// for the next start; a temporary smoke state's server is removed.
	process.once("exit", () =>
		corePostgres?.stop({ remove: temporarySmokeState !== null }),
	);
	// Until the servers run, a stop signal has nothing else to wait for. Without
	// this it would end the process without stopping Postgres.
	const quit = () => process.exit(130);
	process.once("SIGINT", quit);
	process.once("SIGTERM", quit);
	let coreDatabaseUrl = localCoreDatabaseUrl();
	if (!coreDatabaseUrl) {
		console.log("→ Starting local Postgres for the core store");
		corePostgres = await startLocalCorePostgres(statePath);
		coreDatabaseUrl = corePostgres.url;
	}
	console.log("→ Installing the core schema");
	installLocalCoreSchema(coreDatabaseUrl);
	const localEnvironment = {
		...inferenceEnvironment,
		TEDIX_LOCAL_PERSIST_TO: statePath,
		TEDIX_LOCAL_RUN_MODE: options.demo ? "demo" : "start",
		[LOCAL_CORE_DATABASE_URL_ENV]: coreDatabaseUrl,
		// A known port lets the launcher wait for workspace storage, which the
		// API calls during onboarding.
		TEDIX_LOCAL_WORKSPACE_PORT: String(
			await new Promise<number>((resolvePort, reject) => {
				const server = createServer();
				server.once("error", reject);
				server.listen(0, "localhost", () => {
					const port = (server.address() as { port: number }).port;
					server.close((error) => (error ? reject(error) : resolvePort(port)));
				});
			}),
		),
		...(options.demo
			? { TEDIX_LOCAL_WORKSPACE_SEED_TOKEN: randomBytes(32).toString("hex") }
			: {}),
	};
	if (options.inference === "workers-ai") {
		const gateway = inferenceEnvironment.TEDIX_LOCAL_AI_GATEWAY_ID;
		console.warn(
			gateway
				? `⚠ Paid Workers AI via AI Gateway (${gateway}).`
				: "⚠ Paid Workers AI directly. AI Gateway limits and logging do not apply.",
		);
	}
	console.log("→ Configuring the isolated local installation");
	await run(
		"bun",
		["scripts/local-installation-seed.ts"],
		false,
		localEnvironment,
	);
	if (options.demo) {
		console.log("→ Seeding the optional deterministic demo workspace and tedi");
		await run("bun", ["run", "dev:local:demo-seed"], false, localEnvironment);
		console.log(
			"→ Seeding the sample company: Activity, Decisions and decided history",
		);
		await run(
			"bun",
			["run", "dev:local:demo-pack-seed"],
			false,
			localEnvironment,
		);
	} else {
		console.log("→ Keeping product state blank for first-run onboarding");
	}
	await buildScreens(options, inferenceEnvironment, localEnvironment);
	await assertLauncherPortsAvailable();
	console.log("→ Starting the API, MCP gateway and Tedix OS");

	// Three servers print hundreds of lines; keep them in a file so the ready
	// lines stay visible. --verbose streams them here instead.
	const serverLogPath = options.smoke ? null : join(statePath, "server.log");
	if (serverLogPath) mkdirSync(statePath, { recursive: true });
	const serverLog =
		serverLogPath && !options.verbose
			? createWriteStream(serverLogPath, { flags: "a" })
			: null;
	let capturedOutput = "";
	const capture = (chunk: Buffer) => {
		serverLog?.write(chunk);
		capturedOutput = `${capturedOutput}${chunk.toString()}`.slice(-64_000);
	};
	interface StackExit {
		error?: Error;
		code: number | null;
		signal: NodeJS.Signals | null;
	}
	// The first stage to exit or fail ends the whole stack.
	let settleExit: (exit: StackExit) => void = () => {};
	const stackExit = new Promise<StackExit>((resolve) => {
		settleExit = resolve;
	});
	const stages: ChildProcess[] = [];
	const startStage = (packages: readonly string[]) => {
		if (stopping) throw new Error("Stopped before Local Tedix was ready");
		const stage = spawn("bunx", localStackStageCommand(packages), {
			stdio: options.verbose
				? ["ignore", "inherit", "inherit"]
				: ["ignore", "pipe", "pipe"],
			detached: true,
			env: {
				...process.env,
				...localEnvironment,
			},
		});
		stage.stdout?.on("data", capture);
		stage.stderr?.on("data", capture);
		stage.once("error", (error) =>
			settleExit({ error, code: null, signal: null }),
		);
		stage.once("exit", (code, signal) => settleExit({ code, signal }));
		stages.push(stage);
	};
	const readyBeforeExit = async (ready: Promise<void>) => {
		const exit = await Promise.race([ready.then(() => null), stackExit]);
		if (exit)
			throw new Error(
				exit.error?.message ??
					`stack exited with ${exit.code ?? exit.signal ?? "unknown"}`,
			);
	};
	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		for (const stage of stages) stopProcessGroup(stage);
	};
	process.off("SIGINT", quit);
	process.off("SIGTERM", quit);
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);

	try {
		const readyDeadline = Date.now() + READY_TIMEOUT_MS;
		const [apiStage, gatewayAndOsStage] = LOCAL_STACK_STAGES;
		startStage(apiStage);
		await readyBeforeExit(waitForLocalApi(readyDeadline - Date.now()));
		startStage(gatewayAndOsStage);
		await readyBeforeExit(waitForLocalDemo(readyDeadline - Date.now()));
		await readyBeforeExit(
			waitUntilReady(
				async (signal) => {
					try {
						const response = await fetch(
							`http://localhost:${localEnvironment.TEDIX_LOCAL_WORKSPACE_PORT}/health`,
							{ signal },
						);
						return (
							response.ok &&
							((await response.json()) as { service?: string }).service ===
								"workspace-do"
						);
					} catch {
						return false;
					}
				},
				readyDeadline - Date.now(),
				"Local workspace storage",
			),
		);
		if (options.demo) {
			console.log("→ Provisioning seeded workspace file storage");
			await run(
				"bun",
				["scripts/local-workspace-seed.ts"],
				true,
				localEnvironment,
			);
			await readyBeforeExit(
				waitForLocalWorkspaceStorage(readyDeadline - Date.now()),
			);
			if (options.inference === "local") {
				const client = getApiClient<ApiContract>(`${LOCAL_OS_URL}/api`);
				// Direct health and seeding can succeed before the API's workspace
				// binding connects. Check it through the same proxy Chat uses.
				await readyBeforeExit(
					waitUntilReady(
						async (signal) => {
							try {
								await client.workspaceUnread.recentChats({}, { signal });
								const { workspace } =
									await client.osWorkspaces.workspaces.personal(
										{ create: true, defaultChats: true },
										{ signal },
									);
								return workspace !== null;
							} catch {
								return false;
							}
						},
						readyDeadline - Date.now(),
						"The private workspace for local Chat",
					),
				);
			}
		}
		console.log(`\n✓ Tedix OS: ${LOCAL_OS_URL}`);
		console.log(`✓ API health: ${LOCAL_API_URL}/health`);
		console.log(LOCAL_LOOPBACK_MESSAGE);
		if (corePostgres)
			console.log(
				`  Core data: ${corePostgres.description} ${temporarySmokeState ? "(removed on exit)" : "(stops with this terminal, kept for the next start)"}`,
			);
		console.log(
			options.inference === "local"
				? `  Data and model requests stay on this computer. Local state: ${statePath}.\n`
				: options.inference === "workers-ai"
					? `  Data stays in ${statePath}; model turns use opt-in Workers AI inference.\n`
					: `  Data stays in ${statePath} and no cloud account is used.\n`,
		);
		if (serverLog)
			console.log(
				`  Server logs: ${serverLogPath} (add --verbose to stream them here)\n`,
			);

		if (!options.smoke && process.env.TEDIX_LOCAL_OPEN_BROWSER === "1") {
			const browserCommand =
				process.platform === "darwin"
					? "open"
					: process.platform === "win32"
						? "cmd"
						: "xdg-open";
			const browserArgs =
				process.platform === "win32"
					? ["/c", "start", "", LOCAL_OS_URL]
					: [LOCAL_OS_URL];
			const browser = spawnSync(browserCommand, browserArgs, {
				stdio: "ignore",
				timeout: 5000,
			});
			if (browser.error || browser.status !== 0)
				console.log(`Open ${LOCAL_OS_URL} to finish onboarding.`);
		}

		if (options.smoke) {
			await run(
				"bun",
				["run", "dev:local:demo-acceptance"],
				true,
				localEnvironment,
			);
			stop();
		} else {
			const exit = await stackExit;
			if (exit.error) throw exit.error;
			if (!stopping && exit.code !== 0 && exit.signal !== "SIGTERM")
				throw new Error(
					`Local stack exited with ${exit.code ?? exit.signal ?? "unknown"}`,
				);
		}
	} catch (error) {
		if (capturedOutput) console.error(`\n${capturedOutput.trim()}\n`);
		throw error;
	} finally {
		stop();
	}
}

if (import.meta.main) {
	await main();
}
