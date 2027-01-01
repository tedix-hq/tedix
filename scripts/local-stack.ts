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
import { createServer } from "node:net";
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
	downloadLocalCorePostgres,
	installLocalCoreSchema,
	LOCAL_CORE_DATABASE_URL_ENV,
	type LocalCorePostgres,
	localCoreDatabaseUrl,
	removeLocalCorePostgres,
	startLocalCorePostgres,
} from "./lib/local-core-postgres";
import {
	assertLauncherPortsAvailable,
	LOCAL_API_URL,
	LOCAL_MCP_URL,
	LOCAL_OS_URL,
} from "./lib/local-ports";
import { orExit, run, step } from "./lib/local-progress";
import {
	processorTime,
	type StartWatch,
	waitUntilReady,
} from "./lib/local-wait";
import { buildLocalApps, configureLocalApps } from "./lib/local-apps";
import { removeDesktopExamples } from "./local-desktop-workspace";

const LOCAL_LOOPBACK_MESSAGE =
	"✓ Every server answers on this machine only (loopback).";

export type LocalInferenceBackend = "workers-ai" | "local";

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
	desktop: boolean;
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
		"--desktop",
		"--verbose",
		"--build-only",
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
		desktop: arguments_.includes("--desktop"),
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
	if (
		options.desktop &&
		(options.demo || options.smoke || options.restartSmoke)
	)
		throw new Error("--desktop starts a personal workspace for the Mac app");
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

function waitForLocalWorkspaceStorage(
	watch: StartWatch,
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
		"the connection to workspace storage",
		watch,
	);
}

export function waitForLocalDemo(watch: StartWatch): Promise<void> {
	// The API has already booted alone. Probe the running services together
	// so a slow gateway cannot consume the OS check's entire five seconds.
	const checks = {
		"the API": isApiReady,
		"the MCP gateway": isMcpReady,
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
		() => pending.join(" and ") || "Tedix",
		watch,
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
 * The skill runner carries out a skill's own steps when someone runs it.
 */
export const LOCAL_STACK_STAGES = [
	["@tedix/api"],
	[
		"@tedix/mcp",
		"@tedix/os",
		"@tedix/workspace-do",
		"@tedix/mcp-ui",
		"@tedix/skill-runtime",
	],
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
	if (!child.pid) return;
	// Servers it started can outlive it, and would keep their ports.
	const signalGroup = (signal: NodeJS.Signals) => {
		try {
			process.kill(-child.pid!, signal);
		} catch {
			/* All gone. */
		}
	};
	signalGroup("SIGTERM");
	setTimeout(() => signalGroup("SIGKILL"), 2_000);
}

function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "localhost", () => {
			const port = (server.address() as { port: number }).port;
			server.close((error) => (error ? reject(error) : resolvePort(port)));
		});
	});
}

/** Whether the service on this port says it is the one named here. */
async function isServiceReady(
	port: string,
	service: string,
	signal: AbortSignal,
): Promise<boolean> {
	try {
		const response = await fetch(`http://localhost:${port}/health`, { signal });
		return (
			response.ok &&
			((await response.json()) as { service?: string }).service === service
		);
	} catch {
		return false;
	}
}

async function buildApps(
	{ demo, desktop }: RunLocalOptions,
	localEnvironment: Record<string, string>,
): Promise<void> {
	// The builds the Mac app ships were made with the usual ports, and take
	// other ones when they start.
	const ships = desktop || process.env.TEDIX_LOCAL_REUSE_BUILDS === "1";
	const osEnvironment = {
		CI: "1",
		TEDIX_BUILD_API_URL: `${ships ? "http://localhost:3030" : LOCAL_OS_URL}/api`,
		TEDIX_BUILD_DESCOPE_PROJECT_ID: LOCAL_OS_BUILD_SENTINELS.DESCOPE_PROJECT_ID,
		TEDIX_BUILD_DESCOPE_BASE_URL: LOCAL_OS_BUILD_SENTINELS.DESCOPE_BASE_URL,
		TEDIX_BUILD_LOCAL_DEMO_ENABLED: "true",
		TEDIX_BUILD_SAMPLE_DATA: demo ? "true" : "false",
		TEDIX_BUILD_LOCAL_FIRST_RUN_ENABLED: demo || desktop ? "false" : "true",
	};
	const buildPackage = (name: string, environment: Record<string, string>) =>
		run(
			"bunx",
			["vp", "run", "--filter", name, "build:local"],
			false,
			environment,
		);
	await buildLocalApps({
		inputs: {
			...osEnvironment,
			LOCAL_MCP_URL: ships ? "http://localhost:3000" : LOCAL_MCP_URL,
			TEDIX_BUILD_SHA: process.env.TEDIX_BUILD_SHA ?? "",
		},
		build: async () => {
			// Build everything before starting it. On a clean Mac, Vite's dev
			// dependency scan can consume the whole readiness window. The builds
			// use isolated development bindings, including the local core store.
			await step("Building the services", async () => {
				for (const app of ["api", "workspace-do", "tedi-runtime"])
					await run(
						"bun",
						[
							"--cwd",
							`apps/${app}`,
							"../../scripts/dev-local.ts",
							"build-worker",
						],
						false,
						localEnvironment,
					);
				await buildPackage("@tedix/mcp-ui", localEnvironment);
				await buildPackage("@tedix/mcp", localEnvironment);
				await buildPackage("@tedix/skill-runtime", localEnvironment);
			});
			await step("Building the screens", () =>
				buildPackage("@tedix/os", osEnvironment),
			);
		},
	});
}

/** Starts everything. `scripts/run-local.ts` has checked and installed what this needs. */
export async function startLocalStack(arguments_: string[]): Promise<void> {
	const options = parseRunLocalOptions(arguments_);
	const runMode = options.desktop ? "desktop" : options.demo ? "demo" : "start";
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
	if (arguments_.includes("--build-only")) {
		const state = mkdtempSync(join(tmpdir(), "tedix-build-local-"));
		try {
			await buildApps(options, {
				...inferenceEnvironment,
				TEDIX_LOCAL_RUN_MODE: runMode,
				TEDIX_LOCAL_PERSIST_TO: state,
				[LOCAL_CORE_DATABASE_URL_ENV]: "postgres://postgres@127.0.0.1:9/tedix",
			});
		} finally {
			rmSync(state, { recursive: true, force: true });
		}
		return;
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
		await downloadLocalCorePostgres();
		corePostgres = await step("Starting local Postgres", () =>
			startLocalCorePostgres(statePath),
		);
		coreDatabaseUrl = corePostgres.url;
	}
	console.log("→ Preparing the database");
	installLocalCoreSchema(coreDatabaseUrl);
	const tediKey = randomBytes(32).toString("hex");
	const localEnvironment = {
		...inferenceEnvironment,
		TEDIX_LOCAL_TEDI_KEY: tediKey,
		TEDIX_LOCAL_PERSIST_TO: statePath,
		TEDIX_LOCAL_RUN_MODE: runMode,
		[LOCAL_CORE_DATABASE_URL_ENV]: coreDatabaseUrl,
		// Nobody edits the source here, so no build tool stays running.
		TEDIX_LOCAL_BUILT_WORKERS: "1",
		// A known port lets the launcher wait for workspace storage, which the
		// API calls during onboarding, and for the skill runner.
		TEDIX_LOCAL_WORKSPACE_PORT: String(await freePort()),
		TEDIX_LOCAL_SKILL_PORT: String(await freePort()),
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
	await run(
		"bun",
		["scripts/local-installation-seed.ts"],
		false,
		localEnvironment,
	);
	if (options.demo || options.desktop)
		await run("bun", ["scripts/local-demo-seed.ts"], false, localEnvironment);
	if (options.demo)
		await step("Adding the sample company", async () => {
			await run(
				"bun",
				["run", "dev:local:demo-pack-seed"],
				false,
				localEnvironment,
			);
		});
	await buildApps(options, localEnvironment);
	configureLocalApps({
		coreDatabaseUrl,
		tediKey,
		aiMode:
			options.inference === "workers-ai"
				? inferenceEnvironment.TEDIX_LOCAL_AI_GATEWAY_ID
					? "gateway"
					: "direct"
				: (options.inference ?? ""),
	});
	await assertLauncherPortsAvailable();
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
	const ended = new AbortController();
	const watch: StartWatch = {
		used: processorTime(() => stages.flatMap((stage) => stage.pid ?? [])),
		signal: ended.signal,
	};
	void stackExit.then(({ error, code, signal }) =>
		ended.abort(
			error ?? new Error(`stack exited with ${code ?? signal ?? "unknown"}`),
		),
	);
	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		ended.abort(new Error("Stopped before Local Tedix was ready"));
		for (const stage of stages) stopProcessGroup(stage);
	};
	process.off("SIGINT", quit);
	process.off("SIGTERM", quit);
	// The same stop can arrive twice: from the terminal and from the starter.
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);

	try {
		const [apiStage, gatewayAndOsStage] = LOCAL_STACK_STAGES;
		await step("Starting Tedix", async () => {
			startStage(apiStage);
			await waitUntilReady(isApiReady, "the API", watch);
			startStage(gatewayAndOsStage);
			await waitForLocalDemo(watch);
			await waitUntilReady(
				(signal) =>
					isServiceReady(
						localEnvironment.TEDIX_LOCAL_WORKSPACE_PORT,
						"workspace-do",
						signal,
					),
				"workspace storage",
				watch,
			);
			await waitUntilReady(
				(signal) =>
					isServiceReady(
						localEnvironment.TEDIX_LOCAL_SKILL_PORT,
						"skill-runtime",
						signal,
					),
				"the skill runner",
				watch,
			);
		});
		if (options.demo) {
			console.log("→ Adding the sample files");
			// On a busy computer the database can answer too late for one try.
			// A workspace that has its files keeps them, so trying again is safe.
			await waitUntilReady(
				() =>
					run(
						"bun",
						["scripts/local-workspace-seed.ts"],
						true,
						localEnvironment,
					).then(
						() => true,
						() => false,
					),
				"the sample files",
				watch,
			);
		}
		if (options.demo || options.desktop) {
			await waitForLocalWorkspaceStorage(watch);
			const client = getApiClient<ApiContract>(`${LOCAL_OS_URL}/api`);
			if (options.desktop) {
				await removeDesktopExamples(coreDatabaseUrl, statePath, client);
				await client.osWorkspaces.gadgets.installWorkDefaults({});
			}
			if (options.inference === "local") {
				// Direct health and seeding can succeed before the API's workspace
				// binding connects. Check it through the same proxy Chat uses.
				await waitUntilReady(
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
					"the private workspace for chat",
					watch,
				);
			}
		}
		console.log(`\n✓ Tedix OS: ${LOCAL_OS_URL}`);
		console.log(`✓ API health: ${LOCAL_API_URL}/health`);
		console.log(LOCAL_LOOPBACK_MESSAGE);
		if (!options.smoke)
			console.log(
				"  Open the first address in your browser. Stop with Ctrl+C.\n",
			);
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
			await run("bun", ["run", "dev:local:demo-acceptance"], true, {
				...localEnvironment,
				TEDIX_LOCAL_CHECK_MEMBER_HANDOVER:
					options.demo && temporarySmokeState && corePostgres ? "1" : "",
			});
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
		// A check has no log file to look in.
		if (capturedOutput && !serverLog)
			console.error(`\n${capturedOutput.trim()}\n`);
		if (!serverLog || stopping) throw error;
		throw new Error(
			`${(error as Error).message}\n\nThe last lines of ${serverLogPath}:\n${capturedOutput.trim().split("\n").slice(-25).join("\n")}`,
		);
	} finally {
		stop();
	}
}

if (import.meta.main)
	await orExit(() => startLocalStack(process.argv.slice(2)));
