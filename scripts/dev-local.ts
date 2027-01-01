#!/usr/bin/env bun

import { localFolderConfig } from "@tedix/api-contract/schemas/local-folder";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import {
	localModelConfig,
	localModelRef,
} from "@tedix/api-contract/schemas/local-model";
import {
	LOCAL_WORKERS_AI_MODEL,
	LOCAL_WORKSPACE_WORKERS_AI_MODELS,
} from "./lib/local-workers-ai-model";
import { localCoreDatabaseUrl } from "./lib/local-core-postgres";

type JsonObject = Record<string, unknown>;

const REMOTE_ONLY_BINDINGS = [
	"ai",
	"ai_search_namespaces",
	"artifacts",
	"dispatch_namespaces",
	"flagship",
] as const;

const localApiUrl = process.env.TEDIX_LOCAL_API_PORT
	? `http://localhost:${process.env.TEDIX_LOCAL_API_PORT}`
	: process.env.TEDIX_LOCAL_API_URL?.trim() || "http://localhost:8787";
const localCompatibilityDate =
	process.env.TEDIX_LOCAL_COMPATIBILITY_DATE?.trim();
const localInferenceEnabled =
	process.env.TEDIX_LOCAL_INFERENCE_ENABLED === "true";
const localInferenceBackend = localInferenceEnabled
	? process.env.TEDIX_LOCAL_INFERENCE_BACKEND?.trim()
	: null;
const localWorkersAiAccountId =
	process.env.TEDIX_LOCAL_WORKERS_AI_ACCOUNT_ID?.trim();
if (
	localInferenceBackend !== null &&
	localInferenceBackend !== "local" &&
	localInferenceBackend !== "workers-ai"
) {
	throw new Error(
		`Unsupported TEDIX_LOCAL_INFERENCE_BACKEND: ${localInferenceBackend || "(missing)"}. Set local or workers-ai`,
	);
}
const localAiGatewayId = process.env.TEDIX_LOCAL_AI_GATEWAY_ID?.trim();
const directWorkersAi = process.env.TEDIX_LOCAL_WORKERS_AI_ROUTE === "direct";
if (
	localInferenceBackend === "workers-ai" &&
	(!localWorkersAiAccountId || !/^[a-f\d]{32}$/i.test(localWorkersAiAccountId))
) {
	throw new Error(
		"TEDIX_LOCAL_INFERENCE_BACKEND=workers-ai requires a 32-character TEDIX_LOCAL_WORKERS_AI_ACCOUNT_ID",
	);
}
const explicitLocalPersistTo = process.env.TEDIX_LOCAL_PERSIST_TO?.trim();
const localModel =
	localInferenceBackend === "local"
		? localModelConfig({
				ENVIRONMENT: "development",
				TEDIX_LOCAL_DEMO_ENABLED: "true",
				TEDIX_LOCAL_INFERENCE_BACKEND: localInferenceBackend,
				TEDIX_LOCAL_MODEL_BASE_URL: process.env.TEDIX_LOCAL_MODEL_BASE_URL,
				TEDIX_LOCAL_MODEL_IDS: process.env.TEDIX_LOCAL_MODEL_IDS,
				TEDIX_LOCAL_MODEL_API_KEY: process.env.TEDIX_LOCAL_MODEL_API_KEY,
			})
		: null;
if (localInferenceBackend === "local" && !localModel)
	throw new Error("Local inference requires a loopback base URL and model IDs");

/** The chosen folder, which the desktop app serves to this workspace. */
const localFolder = localFolderConfig({
	ENVIRONMENT: "development",
	TEDIX_LOCAL_DEMO_ENABLED: "true",
	TEDIX_LOCAL_FOLDER_URL: process.env.TEDIX_LOCAL_FOLDER_URL,
	TEDIX_LOCAL_FOLDER_KEY: process.env.TEDIX_LOCAL_FOLDER_KEY,
});

const LOCAL_VARS: Record<string, string> = {
	ENVIRONMENT: "development",
	API_URL: localApiUrl,
	MCP_URL: `http://localhost:${process.env.TEDIX_LOCAL_MCP_PORT || "3000"}`,
	MCP_UI_URL: `http://localhost:${process.env.TEDIX_LOCAL_MCP_UI_PORT || "3001"}`,
	OS_URL: `http://localhost:${process.env.TEDIX_LOCAL_OS_PORT || "3030"}`,
	TEDI_DEV_BASE_URL: "http://localhost:3007",
	PUBLIC_URL: "http://localhost:3010",
	DESCOPE_PROJECT_ID: "local-development-disabled",
	DESCOPE_BASE_URL: "http://127.0.0.1:9",
	DESCOPE_AIH_BASE_URL: "http://127.0.0.1:9",
	CF_ACCOUNT_ID: "local-development-disabled",
	CF_ACCOUNT_HASH: "local-development-disabled",
	AI_GATEWAY_ACCOUNT_ID: "local-development-disabled",
	AI_GATEWAY_LLM_ID: "local-development-disabled",
	ASSETS_URL: `${localApiUrl}/assets`,
	DOCS_BASE_DOMAIN: "localhost",
	ANALYTICS_ENGINE_DATASET: "tedix_local_analytics",
	CODEMODE_ANALYTICS_DATASET: "tedix_local_codemode",
	R2_SQL_WAREHOUSE: "local-development-disabled",
	STRIPE_BILLING_PORTAL_CONFIGURATION_ID: "local-development-disabled",
	STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID: "local-development-disabled",
	DATAFORSEO_MANAGED_ENABLED: "false",
	TEDIX_LOCAL_DEMO_ENABLED: "true",
	TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
	TEDIX_FLEET_AUTHORITY_MODE: "disabled",
	AGENT_REVIEW_PROJECT_ID: "",
	TEDIX_RUNTIME_ENTITLEMENT_GRANTS: localInferenceEnabled
		? JSON.stringify([
				{
					key: "local-inference",
					status: "active",
					source: "operator",
				},
			])
		: "[]",
	GRAPH_DB_URI: "neo4j://127.0.0.1:9",
};

// Explicit shell overrides affect generated local config only, not tracked files.
// The prefix isolates overrides from ambient variables such as ENVIRONMENT:
// `TEDIX_DEV_VAR_TEDIX_LOCAL_DEMO_ENABLED=false bun dev`.
const SHELL_VAR_OVERRIDE_PREFIX = "TEDIX_DEV_VAR_";

// Allow behavior switches, never account, credential, or endpoint wiring.
const SHELL_OVERRIDABLE_VARS = new Set([
	// Select a model on the already configured Workers AI account/gateway.
	"KERNEL_WORKERS_AI_MODEL",
	// Disable demo seeding to test an empty first run.
	"TEDIX_LOCAL_DEMO_ENABLED",
	// Billing settlement is disabled locally unless explicitly enabled.
	"TEDIX_BILLING_SETTLEMENT_MODE",
	// Select the managed DataForSEO path without supplying credentials.
	"DATAFORSEO_MANAGED_ENABLED",
	// Select environment-specific branches without changing destinations.
	"ENVIRONMENT",
	// Override the inferred grant set with an explicit JSON policy value.
	"TEDIX_RUNTIME_ENTITLEMENT_GRANTS",
]);

// Reject destination/identity overrides case-insensitively before the allowlist
// check, so an allowlist edit cannot redirect local runs to production.
// Include every non-behavior LOCAL_VARS key here; keep this list independent of
// SHELL_OVERRIDABLE_VARS so changing that set cannot remove a denied name.
const NEVER_OVERRIDABLE_VARS = new Set(
	[
		"DESCOPE_PROJECT_ID",
		"DESCOPE_BASE_URL",
		"DESCOPE_AIH_BASE_URL",
		"CF_ACCOUNT_ID",
		"CF_ACCOUNT_HASH",
		"AI_GATEWAY_ACCOUNT_ID",
		"AI_GATEWAY_LLM_ID",
		"GRAPH_DB_URI",
		"DATABASE_ID",
		"R2_SQL_WAREHOUSE",
		"API_URL",
		"MCP_URL",
		"OS_URL",
		"MCP_UI_URL",
		"TEDI_DEV_BASE_URL",
		"PUBLIC_URL",
		"ASSETS_URL",
		"DOCS_BASE_DOMAIN",
		// Telemetry destinations: repointing one writes local dev traffic into a
		// production dataset, which is the same hazard wearing a different name.
		"ANALYTICS_ENGINE_DATASET",
		"CODEMODE_ANALYTICS_DATASET",
		// Stripe objects live in a real Stripe account; a local run must never name
		// one, in either mode.
		"STRIPE_BILLING_PORTAL_CONFIGURATION_ID",
		"STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID",
	].map((name) => name.toLowerCase()),
);

/**
 * Reads the shell's `TEDIX_DEV_VAR_*` entries into a plain name -> value map.
 *
 * Throws on a denied name (identity/credential/endpoint) and on an unknown one:
 * a typo'd override that silently did nothing would be worse than a hard stop,
 * since the run would look configured and behave as if it were not.
 */
export function resolveShellVarOverrides(
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const overrides: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (!key.startsWith(SHELL_VAR_OVERRIDE_PREFIX)) continue;
		const name = key.slice(SHELL_VAR_OVERRIDE_PREFIX.length);
		if (name.length === 0) {
			throw new Error(`${key} names no var to override.`);
		}
		if (NEVER_OVERRIDABLE_VARS.has(name.toLowerCase())) {
			throw new Error(
				`${key} is refused: ${name} carries account, credential, or endpoint identity, and local dev must never be re-pointed at production.`,
			);
		}
		if (!SHELL_OVERRIDABLE_VARS.has(name)) {
			throw new Error(
				`${key} is not an overridable local var. Allowed: ${[...SHELL_OVERRIDABLE_VARS].sort().join(", ")}. Add ${name} to SHELL_OVERRIDABLE_VARS in scripts/dev-local.ts only if it is a behaviour switch.`,
			);
		}
		overrides[name] = value;
	}
	return overrides;
}

/**
 * Precedence is shell > LOCAL_VARS > committed wrangler.jsonc, so this runs
 * last and gets the final word.
 */
function applyShellVarOverrides(config: JsonObject): void {
	const overrides = resolveShellVarOverrides();
	if (Object.keys(overrides).length === 0) return;
	if (!isObject(config.vars)) return;

	const applied: string[] = [];
	for (const [name, value] of Object.entries(overrides)) {
		// Only a var the app actually declares — LOCAL_VARS' force-added keys are
		// already present in `vars` by this point, so they are covered too. An
		// override can therefore only ever write a string into an existing `vars`
		// key: it cannot reintroduce a remote binding, an `account_id`, an `env`
		// block, or a route, and every `sanitize` guarantee still holds.
		if (!(name in config.vars)) continue;
		config.vars[name] = value;
		applied.push(`${name}=${value}`);
	}
	// Once per generated config, on stderr, so a weird local run is diagnosable.
	// Only allowlisted names reach here, so this can never print a denied value.
	if (applied.length > 0) {
		console.error(
			`[dev-local] ${String(config.name)}: shell var overrides ${applied.join(" ")}`,
		);
	}
}

// `LOCAL_VARS` is a Record, so indexing it yields `string | undefined` under
// noUncheckedIndexedAccess. These two keys are declared literally above, so
// require them explicitly rather than widening the map or asserting.
function requireLocalVar(key: string): string {
	const value = LOCAL_VARS[key];
	if (value === undefined) {
		throw new Error(`[dev-local] missing required LOCAL_VARS entry: ${key}`);
	}
	return value;
}

const LOCAL_PROCESS_ENV: Record<string, string> = {
	DESCOPE_PROJECT_ID: requireLocalVar("DESCOPE_PROJECT_ID"),
	DESCOPE_BASE_URL: requireLocalVar("DESCOPE_BASE_URL"),
	TEDIX_BUILD_DESCOPE_PROJECT_ID: requireLocalVar("DESCOPE_PROJECT_ID"),
	TEDIX_BUILD_DESCOPE_BASE_URL: requireLocalVar("DESCOPE_BASE_URL"),
};

const LOCAL_D1_DATABASE_ID = "00000000-0000-0000-0000-000000000000";
const LOCAL_API_WORKER_NAME = "public-installation-api";
const LOCAL_WORKSPACE_WORKER_NAME = "public-installation-workspace-do";
const LOCAL_RUNTIME_WORKER_NAME = "public-installation-tedi-runtime";

function isObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sanitize);
	if (!isObject(value)) return value;

	const output: JsonObject = {};
	for (const [key, child] of Object.entries(value)) {
		if (key === "compatibility_date" && localCompatibilityDate) {
			output[key] = localCompatibilityDate;
			continue;
		}
		if (
			key === "account_id" ||
			key === "env" ||
			key === "secrets" ||
			key === "routes" ||
			key === "route" ||
			key === "tail_consumers" ||
			REMOTE_ONLY_BINDINGS.includes(
				key as (typeof REMOTE_ONLY_BINDINGS)[number],
			)
		) {
			continue;
		}
		if (key === "remote") {
			output[key] = false;
			continue;
		}
		if (key === "database_id") {
			output[key] = LOCAL_D1_DATABASE_ID;
			continue;
		}
		output[key] = sanitize(child);
	}

	if (isObject(output.vars)) {
		for (const [key, replacement] of Object.entries(LOCAL_VARS)) {
			if (key in output.vars) output.vars[key] = replacement;
		}
		// These two public identifiers are mandatory for the credential-free demo,
		// even when production declares them through `secrets.required` only.
		output.vars.DESCOPE_PROJECT_ID = LOCAL_VARS.DESCOPE_PROJECT_ID;
		output.vars.DESCOPE_BASE_URL = LOCAL_VARS.DESCOPE_BASE_URL;
		output.vars.TEDIX_LOCAL_DEMO_ENABLED = LOCAL_VARS.TEDIX_LOCAL_DEMO_ENABLED;
		// Both the sample demo and the Mac app use the bundled local owner.
		if (["demo", "desktop"].includes(process.env.TEDIX_LOCAL_RUN_MODE ?? ""))
			output.vars.TEDIX_DEMO_SENDING_OFF = "true";
	}
	return output;
}

function alignLocalServiceIdentities(config: JsonObject): void {
	if (config.name === "tedix-api" || config.name === LOCAL_API_WORKER_NAME) {
		config.name = LOCAL_API_WORKER_NAME;
	}
	if (!Array.isArray(config.services)) return;
	for (const service of config.services) {
		if (
			isObject(service) &&
			service.binding === "API_SERVICE" &&
			typeof service.service === "string"
		) {
			service.service = LOCAL_API_WORKER_NAME;
		}
		// Workspace app calls and a tedi's wakes leave the API on TEDI_SERVICE. A
		// deployment relays them through the tedi edge Worker, which does not run
		// locally, so the local API calls the runtime that hosts both directly.
		if (
			config.name === LOCAL_API_WORKER_NAME &&
			isObject(service) &&
			service.binding === "TEDI_SERVICE"
		) {
			service.service = LOCAL_RUNTIME_WORKER_NAME;
			delete service.entrypoint;
		}
	}
}

// Keep the local key across restarts: it also encrypts stored secrets, so it
// belongs beside them. The Mac app replaces the source directory on an update.
// Never inherit a deployment's key.
function localMasterKey(apiDirectory: string): string {
	const sourceKeyPath = join(apiDirectory, ".wrangler/local-master-key");
	const keyPath = explicitLocalPersistTo
		? join(resolve(explicitLocalPersistTo), "local-master-key")
		: sourceKeyPath;
	mkdirSync(dirname(keyPath), { recursive: true });
	try {
		writeFileSync(
			keyPath,
			// Where the key was kept before it moved beside the data.
			keyPath !== sourceKeyPath && existsSync(sourceKeyPath)
				? readFileSync(sourceKeyPath, "utf8").trim()
				: randomBytes(32).toString("base64"),
			{ flag: "wx", mode: 0o600 },
		);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
			throw error;
	}
	return readFileSync(keyPath, "utf8").trim();
}

/**
 * What the skill runner reads as secrets. It signs a run's own calls with the
 * service token, so the token has to stay the same across restarts. Provider
 * keys in the person's shell stay out: a local skill must not spend on them.
 */
function skillRunnerSecrets(directory: string): Record<string, string> {
	return {
		PLATFORM_SERVICE_TOKEN: createHmac(
			"sha256",
			localMasterKey(join(directory, "../api")),
		)
			.update("skill-runtime service token")
			.digest("hex"),
		GOOGLE_SERVICE_ACCOUNT_KEY: "",
		GEMINI_API_KEY: "",
	};
}

export function createLocalWranglerConfig(configPath: string): JsonObject {
	const errors: ParseError[] = [];
	const parsed = parse(readFileSync(configPath, "utf8"), errors, {
		allowTrailingComma: true,
	}) as unknown;
	if (errors.length > 0 || !isObject(parsed)) {
		throw new Error(`Cannot parse Wrangler config: ${configPath}`);
	}
	const config = sanitize(parsed) as JsonObject;
	const coreDatabaseUrl = localCoreDatabaseUrl();
	if (coreDatabaseUrl && isObject(config.vars) && "CORE_STORE" in config.vars) {
		config.vars.CORE_STORE = "postgres";
		config.vars.CORE_DATABASE_URL = coreDatabaseUrl;
	}
	alignLocalServiceIdentities(config);
	// Service identities have been normalized to the local Worker names.
	const isApi = config.name === LOCAL_API_WORKER_NAME;
	const scanReaderPort = isApi && process.env.TEDIX_LOCAL_SCAN_READER_PORT;
	if (config.name === LOCAL_WORKSPACE_WORKER_NAME) {
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		if (process.env.TEDIX_LOCAL_WORKSPACE_SEED_TOKEN)
			vars.LOCAL_WORKSPACE_SEED_TOKEN =
				process.env.TEDIX_LOCAL_WORKSPACE_SEED_TOKEN;
	}
	if (config.name === LOCAL_RUNTIME_WORKER_NAME) {
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		// The API signs each app session with its key; the runtime checks it.
		vars.SECRETS_MASTER_KEY = localMasterKey(
			join(dirname(configPath), "../api"),
		);
	}
	if (isApi) {
		config.alias = {
			...(isObject(config.alias) ? config.alias : {}),
			"#local-pdf-reader": "./src/services/local-pdf-reader.ts",
		};
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		vars.SECRETS_MASTER_KEY = localMasterKey(dirname(configPath));
		if (scanReaderPort) vars.TEDIX_LOCAL_SCAN_READER_PORT = scanReaderPort;
		// Signs what a tedi shows the local MCP gateway. Without the launcher
		// there is no key, and a tedi then has no tools.
		if (process.env.TEDIX_LOCAL_TEDI_KEY)
			vars.TEDIX_LOCAL_TEDI_KEY = process.env.TEDIX_LOCAL_TEDI_KEY;
	}
	if (localInferenceBackend && isApi) {
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		vars.KERNEL_ROUTE_HEDGE_AFTER_MS = "0";
	}
	// The API, workspace chat and a tedi's own turns all call the local model.
	const callsLocalModel =
		isApi ||
		config.name === LOCAL_WORKSPACE_WORKER_NAME ||
		config.name === LOCAL_RUNTIME_WORKER_NAME;
	if (localModel && callsLocalModel) {
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		vars.TEDIX_LOCAL_MODEL_BASE_URL = localModel.baseUrl;
		vars.TEDIX_LOCAL_MODEL_IDS = localModel.ids.join(",");
		vars.TEDIX_LOCAL_INFERENCE_BACKEND = "local";
		if (isApi) {
			vars.KERNEL_MODEL_REF = localModelRef(localModel.ids[0]!);
			vars.TEDIX_RUNTIME_ENTITLEMENT_GRANTS = requireLocalVar(
				"TEDIX_RUNTIME_ENTITLEMENT_GRANTS",
			);
		}
	}
	// Wrangler gives `--env-file` only to the first Worker of a process. The
	// runtime runs second, so it names the key to take from the environment.
	if (localModel?.apiKey && config.name === LOCAL_RUNTIME_WORKER_NAME)
		config.secrets = { required: ["TEDIX_LOCAL_MODEL_API_KEY"] };
	if (localFolder && (isApi || config.name === LOCAL_WORKSPACE_WORKER_NAME)) {
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		vars.TEDIX_LOCAL_FOLDER_URL = localFolder.url;
		vars.TEDIX_LOCAL_FOLDER_KEY = localFolder.key;
	}
	// These opt-in services answer on this computer's own address.
	if (
		((localModel && callsLocalModel) ||
			(localFolder && (isApi || config.name === LOCAL_WORKSPACE_WORKER_NAME)) ||
			scanReaderPort) &&
		Array.isArray(config.compatibility_flags)
	)
		config.compatibility_flags = config.compatibility_flags.filter(
			(flag) => flag !== "global_fetch_strictly_public",
		);
	if (localInferenceBackend === "workers-ai" && isApi) {
		// The account id targets the one paid remote capability explicitly. Every
		// data binding was already sanitized above: D1 remains the zero-id local
		// database with `remote: false`, and no production secret enters the Worker.
		config.account_id = localWorkersAiAccountId;
		config.ai = { binding: "AI", remote: true };
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		// Native inference needs an explicit provider ref; Auto requires Gateway auth.
		vars.KERNEL_WORKERS_AI_MODEL = LOCAL_WORKERS_AI_MODEL;
		vars.AI_GATEWAY_ACCOUNT_ID = localWorkersAiAccountId!;
		vars.AI_GATEWAY_LLM_ID = directWorkersAi
			? ""
			: localAiGatewayId || "default";
		vars.AI_GATEWAY_BINDING_PROVIDERS = "";
	} else if (
		localInferenceBackend === "workers-ai" &&
		(config.name === LOCAL_WORKSPACE_WORKER_NAME ||
			config.name === LOCAL_RUNTIME_WORKER_NAME)
	) {
		// Workspace chat and a tedi's own turns use the same account and route as Home.
		config.account_id = localWorkersAiAccountId;
		config.ai = { binding: "AI", remote: true };
		const vars: JsonObject = isObject(config.vars) ? config.vars : {};
		config.vars = vars;
		vars.AI_GATEWAY_ACCOUNT_ID = localWorkersAiAccountId!;
		vars.AI_GATEWAY_LLM_ID = directWorkersAi
			? ""
			: localAiGatewayId || "default";
		vars.AI_GATEWAY_BINDING_PROVIDERS = directWorkersAi ? "" : "workers-ai";
		vars.TEDIX_LOCAL_WORKERS_AI_ROUTE = directWorkersAi ? "direct" : "gateway";
		vars.AI_GATEWAY_AUTO_ALLOWED_MODELS =
			LOCAL_WORKSPACE_WORKERS_AI_MODELS.join(",");
		if (config.name === LOCAL_RUNTIME_WORKER_NAME)
			vars.TEDI_WORKERS_AI_MODEL = LOCAL_WORKERS_AI_MODEL;
	}
	applyShellVarOverrides(config);
	if (
		localInferenceBackend === "workers-ai" &&
		isApi &&
		isObject(config.vars)
	) {
		const model =
			typeof config.vars.KERNEL_WORKERS_AI_MODEL === "string"
				? config.vars.KERNEL_WORKERS_AI_MODEL.trim()
				: "";
		config.vars.KERNEL_MODEL_REF = `workers-ai/${model}`;
	}
	return config;
}

export function writeLocalWranglerConfig(cwd = process.cwd()): string {
	const source = join(cwd, "wrangler.jsonc");
	const target = join(cwd, "wrangler.local.generated.json");
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(
		target,
		`${JSON.stringify(createLocalWranglerConfig(source), null, "\t")}\n`,
	);
	return target;
}

/**
 * Where this checkout's Wrangler/Miniflare dev registry lives.
 *
 * The registry is how locally-running Workers find each other's service
 * bindings, and it defaults to ONE machine-global directory
 * (`$HOME/Library/Preferences/.wrangler/registry` on macOS). Tedix runs several
 * checkouts at once by design — agents work in linked worktrees — and every one
 * of them registers Workers under the SAME names. Whichever booted last wins,
 * so a service binding can silently resolve to another checkout's Worker: a
 * request served by the wrong code with no error anywhere. Scoping the registry
 * to the checkout makes each stack's bindings resolve to its own Workers.
 *
 * Both variables are required and must agree: `wrangler dev` reads
 * WRANGLER_REGISTRY_PATH and Miniflare (the Cloudflare Vite plugin) reads
 * CLOUDFLARE_DEV_REGISTRY_PATH; Miniflare dropped MINIFLARE_REGISTRY_PATH.
 * Missing one splits the stack across two registries — strictly worse than
 * setting none.
 */
export function resolveLocalRegistryPath(cwd = process.cwd()): string {
	const explicit = process.env.TEDIX_LOCAL_REGISTRY_PATH?.trim();
	return explicit
		? resolve(explicit)
		: resolve(cwd, "../../.wrangler/registry");
}

function readRegistration(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Remove the registrations of Workers that are no longer running.
 *
 * A Worker deletes its registry file when it shuts down cleanly. One that was
 * killed (a closed terminal, a crash, the launcher's two-second stop) leaves
 * the file behind, and for the next 90 seconds the registry treats that name
 * as taken: the restarted Worker is not registered, so every service binding
 * to it fails with `Worker "<name>" not found`. A registration names the
 * Worker's debug port; when nothing listens there, the Worker is gone.
 */
export async function removeDeadRegistrations(
	registryPath = resolveLocalRegistryPath(),
): Promise<void> {
	if (!existsSync(registryPath)) return;
	await Promise.all(
		readdirSync(registryPath).map(async (name) => {
			const file = join(registryPath, name);
			const registration = readRegistration(file);
			let address: unknown;
			try {
				address = JSON.parse(registration ?? "").debugPortAddress;
			} catch {
				return;
			}
			if (typeof address !== "string") return;
			const separator = address.lastIndexOf(":");
			const host = address.slice(0, separator).replace(/^\[|\]$/g, "");
			const port = Number(address.slice(separator + 1));
			if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return;
			const listening = await new Promise<boolean>((settle) => {
				const socket = connect({ host, port });
				const finish = (answer: boolean) => {
					socket.destroy();
					settle(answer);
				};
				socket.setTimeout(1_000, () => finish(true));
				socket.once("connect", () => finish(true));
				socket.once("error", () => finish(false));
			});
			// A Worker that started meanwhile has replaced the file: keep its entry.
			if (!listening && readRegistration(file) === registration)
				rmSync(file, { force: true });
		}),
	);
}

export function resolveLocalPersistPath(
	cwd = process.cwd(),
	explicitPath = explicitLocalPersistTo,
): string {
	return explicitPath
		? resolve(explicitPath)
		: resolve(cwd, "../../.wrangler/state");
}

const WORKER_ENTRY = "entry.js";
const workerBuild = (directory: string) =>
	join(directory, ".wrangler/local-build");

/** Builds a Worker for `useWorkerBuild`. It holds no value of this computer. */
function buildWorker(configPath: string): void {
	const directory = dirname(configPath);
	const output = workerBuild(directory);
	rmSync(output, { recursive: true, force: true });
	const built = spawnSync(
		"bunx",
		[
			"wrangler",
			"deploy",
			"--dry-run",
			"--outdir",
			output,
			"--config",
			configPath,
		],
		{
			cwd: directory,
			stdio: "inherit",
			// The same build `wrangler dev` makes, and never a real account.
			env: {
				...process.env,
				...LOCAL_PROCESS_ENV,
				CLOUDFLARE_ENV: "",
				NODE_ENV: "development",
			},
		},
	);
	if (built.status !== 0)
		throw new Error(`Building ${basename(directory)} failed`);
	// Every start of Wrangler parses the whole entry file to see what it
	// exports, for the API 19 MB. This one only names it.
	const { exports } = new Bun.Transpiler({ loader: "js" }).scan(
		readFileSync(join(output, "index.js"), "utf8"),
	);
	writeFileSync(
		join(output, WORKER_ENTRY),
		`export { ${exports.join(", ")} } from "./index.js";\n`,
	);
}

/**
 * Points a Worker's generated config at the build `scripts/local-stack.ts`
 * made. `wrangler dev` otherwise keeps esbuild running to rebuild on every
 * edit, and that holds about 1.5 GB for the API and as much for the tedi
 * runtime.
 */
function useWorkerBuild(configPath: string): void {
	const config = JSON.parse(readFileSync(configPath, "utf8")) as JsonObject;
	config.main = join(workerBuild(dirname(configPath)), WORKER_ENTRY);
	config.no_bundle = true;
	config.find_additional_modules = true;
	config.rules = [{ type: "ESModule", globs: ["index.js"] }];
	delete config.minify;
	delete config.keep_names;
	writeFileSync(configPath, `${JSON.stringify(config, null, "\t")}\n`);
}

/**
 * This process's environment without the names the Workers set themselves. A
 * Worker that reads a secret from the environment would also take those from
 * it, such as an `API_URL` in the person's shell.
 */
function environmentWithoutVars(args: string[]): NodeJS.ProcessEnv {
	const env = { ...process.env };
	args.forEach((flag, index) => {
		if (flag !== "--config") return;
		const { vars } = JSON.parse(
			readFileSync(args[index + 1]!, "utf8"),
		) as JsonObject;
		for (const name of Object.keys(isObject(vars) ? vars : {}))
			delete env[name];
	});
	return env;
}

async function run(): Promise<void> {
	const rawArguments = process.argv.slice(2);
	const requested =
		rawArguments[0] === "--" ? rawArguments.slice(1) : rawArguments;
	if (requested.length === 0) {
		throw new Error("usage: bun scripts/dev-local.ts -- <command> [args...]");
	}
	if (requested[0] === "build-worker") {
		// The build ships in the Mac app. A key left in this directory would
		// ship with it and become every Mac's key.
		if (!explicitLocalPersistTo)
			throw new Error("build-worker needs TEDIX_LOCAL_PERSIST_TO");
		const config = writeLocalWranglerConfig();
		try {
			buildWorker(config);
		} finally {
			rmSync(config, { force: true });
		}
		rmSync(join(workerBuild(process.cwd()), "index.js.map"), { force: true });
		return;
	}

	const wranglerConfigPath = join(process.cwd(), "wrangler.jsonc");
	const configPath = existsSync(wranglerConfigPath)
		? writeLocalWranglerConfig()
		: null;
	let executable = requested[0];
	if (!executable) throw new Error("missing command");
	const args = requested.slice(1);
	const portIndex = args.indexOf("--port");
	const portOverride = process.cwd().endsWith("/apps/api")
		? process.env.TEDIX_LOCAL_API_PORT
		: process.cwd().endsWith("/apps/os")
			? process.env.TEDIX_LOCAL_OS_PORT
			: process.cwd().endsWith("/apps/mcp")
				? process.env.TEDIX_LOCAL_MCP_PORT
				: process.cwd().endsWith("/apps/mcp-ui")
					? process.env.TEDIX_LOCAL_MCP_UI_PORT
					: process.cwd().endsWith("/apps/workspace-do")
						? process.env.TEDIX_LOCAL_WORKSPACE_PORT
						: process.cwd().endsWith("/apps/skill-runtime")
							? process.env.TEDIX_LOCAL_SKILL_PORT
							: undefined;
	if (portIndex >= 0 && portOverride) {
		if (
			!/^\d+$/.test(portOverride) ||
			Number(portOverride) < 1024 ||
			Number(portOverride) > 65535
		)
			throw new Error(
				"Local port overrides must be integers between 1024 and 65535",
			);
		args[portIndex + 1] = portOverride;
	}

	if (basename(executable) === "wrangler") {
		executable = "bunx";
		args.unshift("wrangler");
	}
	if (basename(executable) === "bunx" && args[0] === "wrangler") {
		if (!configPath) {
			throw new Error(
				"wrangler command requires wrangler.jsonc; this workspace is configured through cloudflare.config.ts",
			);
		}
		// `--config <dir>/wrangler.jsonc` in the command adds a Worker to this
		// process, after this directory's primary one. The workspace store runs
		// the tedi runtime beside it: a Durable Object reached through the dev
		// registry from another process loses its name, and AgentTediDO needs it.
		const coHosted: string[] = [];
		for (let index = args.indexOf("--config"); index >= 0;) {
			const source = args[index + 1];
			if (!source) throw new Error("--config needs a wrangler.jsonc path");
			coHosted.push(
				"--config",
				writeLocalWranglerConfig(dirname(resolve(source))),
			);
			args.splice(index, 2);
			index = args.indexOf("--config");
		}
		if (args[1] === "dev" && process.env.TEDIX_LOCAL_BUILT_WORKERS === "1")
			for (const path of [configPath, ...coHosted])
				if (path !== "--config") useWorkerBuild(path);
		args.push("--config", configPath, ...coHosted);
		if (args[1] === "dev" || args[1] === "d1") {
			// `--local` disables Wrangler's remote-binding proxy wholesale. Omit it
			// only for the explicit Workers AI lane: the generated config still marks
			// every data binding `remote: false` and marks only `AI` remote. D1 CLI
			// operations are always local.
			if (args[1] !== "dev" || localInferenceBackend !== "workers-ai") {
				args.push("--local");
			}
			args.push("--persist-to", resolveLocalPersistPath());
			// Several stacks run on this machine at once; Wrangler's fixed default
			// devtools port (9229) makes the second one fail to boot. 0 picks a
			// free port.
			if (args[1] === "dev" && !args.includes("--inspector-port"))
				args.push("--inspector-port", "0");
		}
	}

	await removeDeadRegistrations();
	// Wrangler loads this as a secret binding and redacts it in startup output.
	// The explicit file also takes precedence over developers' ambient .dev.vars.
	const localModelDev =
		localModel &&
		args[0] === "wrangler" &&
		args[1] === "dev" &&
		/\/apps\/(?:api|workspace-do)$/.test(process.cwd());
	const secretDir =
		localModelDev && localModel.apiKey
			? mkdtempSync(join(tmpdir(), "tedix-local-model-"))
			: null;
	if (localModelDev) {
		const envFile = secretDir ? join(secretDir, "model.env") : "/dev/null";
		if (secretDir) {
			// Bearer keys must be printable, with no whitespace or dotenv syntax.
			if (!/^[A-Za-z0-9._~+\/=-]+$/.test(localModel.apiKey!)) {
				rmSync(secretDir, { recursive: true, force: true });
				throw new Error(
					"TEDIX_LOCAL_MODEL_API_KEY must be a valid bearer token",
				);
			}
			writeFileSync(
				envFile,
				`TEDIX_LOCAL_MODEL_API_KEY=${localModel.apiKey}\n`,
				{ mode: 0o600 },
			);
			process.once("exit", () =>
				rmSync(secretDir, { recursive: true, force: true }),
			);
		}
		args.push("--env-file", envFile);
	}
	const child = spawn(executable, args, {
		cwd: process.cwd(),
		env: {
			...(localModelDev ? environmentWithoutVars(args) : process.env),
			...LOCAL_PROCESS_ENV,
			...(localModelDev
				? {
						CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
						CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "true",
					}
				: {}),
			...(process.cwd().endsWith("/apps/skill-runtime")
				? skillRunnerSecrets(process.cwd())
				: {}),
			...(configPath ? { TEDIX_WRANGLER_CONFIG: configPath } : {}),
			CLOUDFLARE_ENV: "",
			WRANGLER_REGISTRY_PATH: resolveLocalRegistryPath(),
			CLOUDFLARE_DEV_REGISTRY_PATH: resolveLocalRegistryPath(),
		},
		stdio: "inherit",
	});
	const code = await new Promise<number>((resolveCode, reject) => {
		child.once("error", reject);
		child.once("exit", (exitCode, signal) =>
			resolveCode(exitCode ?? (signal ? 1 : 0)),
		);
	});
	process.exitCode = code;
}

if (import.meta.main) await run();
