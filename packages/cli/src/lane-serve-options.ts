import {
	configuredExecutor,
	tediSlugSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import {
	ConfiguredLocalExecutorSchema,
	LocalExecutorSchema,
} from "@tedix/api-contract/schemas/local-executor";
import { resolve } from "node:path";
import { readRoutingPolicy, type LocalExecutor } from "./lane-routing";
import { cliTargetError, resolveCliSelectors } from "./organization-target";

export interface ServeOptions {
	executor: LocalExecutor | "any-local";
	coordinated: boolean;
	acceptProposed: boolean;
	project?: string;
	routingConfig?: string;
	tedi?: string;
	idleTakeoverMinutes?: number;
	/** The organization's own rules skill, added to the inherited runner rules. */
	rules?: string;
	repo: string;
	/** True when `--repo` was passed; an explicit repo scopes an any-local lane. */
	repoSpecified?: boolean;
	/** Retained-checkout ceiling under `runs/`; unset uses the default cap. */
	checkoutCapBytes?: number;
	scope: string[];
	install: boolean;
	once: boolean;
	/** Answer machine tool calls only; the supervisor starts one per machine. */
	machineToolsOnly?: boolean;
	sharedBrowserOnly?: boolean;
}

/** Parses a `--checkout-cap-gb` value or its environment fallback. */
function checkoutCapBytes(value: string, source: string): number {
	const gb = Number(value);
	if (!Number.isFinite(gb) || gb <= 0 || gb > 1024 * 1024)
		throw new Error(`${source} must be a positive number of GB`);
	return Math.round(gb * 1024 ** 3);
}
export function parseServeOptions(
	args: string[],
	env = process.env,
): ServeOptions {
	const result: ServeOptions = {
		executor: "codex",
		coordinated: false,
		acceptProposed: false,
		repo: process.cwd(),
		scope: [],
		...(env.TEDIX_LANE_ROUTING_CONFIG
			? { routingConfig: resolve(env.TEDIX_LANE_ROUTING_CONFIG) }
			: {}),
		...(env.TEDIX_LANE_CHECKOUT_CAP_GB
			? {
					checkoutCapBytes: checkoutCapBytes(
						env.TEDIX_LANE_CHECKOUT_CAP_GB,
						"TEDIX_LANE_CHECKOUT_CAP_GB",
					),
				}
			: {}),
		install: false,
		once: false,
	};
	for (let i = 0; i < args.length; i++) {
		const key =
			args[i] === "--placement-config" ? "--routing-config" : args[i]!;
		if (key === "--install") {
			result.install = true;
			continue;
		}
		if (key === "--once") {
			result.once = true;
			continue;
		}
		if (key === "--shared-browser-only") {
			result.sharedBrowserOnly = true;
			continue;
		}
		if (key === "--machine-tools-only") {
			result.machineToolsOnly = true;
			continue;
		}
		if (key === "--coordinated") {
			result.coordinated = true;
			continue;
		}
		if (key === "--accept-proposed") {
			result.acceptProposed = true;
			continue;
		}
		if (
			![
				"--executor",
				"--routing-config",
				"--tedi",
				"--idle-takeover-minutes",
				"--checkout-cap-gb",
				"--project",
				"--rules",
				"--repo",
				"-w",
				"--workspace",
				"--organization",
			].includes(key)
		)
			throw new Error(`Unknown serve option ${key}`);
		const value = args[++i];
		if (!value || value.startsWith("--"))
			throw new Error(`${key} needs a value`);
		if (key === "--executor")
			result.executor =
				value === "any-local" ? value : LocalExecutorSchema.parse(value);
		if (key === "--idle-takeover-minutes")
			result.idleTakeoverMinutes = Number(value);
		if (key === "--checkout-cap-gb")
			result.checkoutCapBytes = checkoutCapBytes(value, key);
		if (key === "--routing-config") result.routingConfig = resolve(value);
		if (key === "--tedi") result.tedi = tediSlugSchema.parse(value);
		if (key === "--project") result.project = value;
		if (key === "--rules") result.rules = value;
		if (key === "--repo") {
			result.repo = resolve(value);
			result.repoSpecified = true;
		}
		if (["-w", "--workspace", "--organization"].includes(key))
			result.scope.push(key === "-w" ? "--workspace" : key, value);
	}
	if (!result.sharedBrowserOnly && !args.includes("--executor"))
		throw new Error("--executor is required");
	if (result.acceptProposed && !result.project)
		throw new Error("--accept-proposed requires --project");
	if (
		result.idleTakeoverMinutes !== undefined &&
		(!Number.isSafeInteger(result.idleTakeoverMinutes) ||
			result.idleTakeoverMinutes < 1 ||
			result.idleTakeoverMinutes > 1440)
	)
		throw new Error(
			"--idle-takeover-minutes must be an integer from 1 to 1440",
		);
	const selectors = new Map<string, string>();
	for (let i = 0; i < result.scope.length; i += 2) {
		const key = result.scope[i]!,
			value = result.scope[i + 1]!;
		if (selectors.has(key) && selectors.get(key) !== value)
			throw new Error(`Conflicting ${key} selectors`);
		selectors.set(key, value);
	}
	const { workspace, organization } = resolveCliSelectors(
		{
			workspace: selectors.get("--workspace"),
			organization: selectors.get("--organization"),
		},
		{ env, fallbackWorkspace: "" },
	);
	if (!workspace || !organization)
		throw cliTargetError(
			"A runner needs an explicit organization and a workspace.",
		);
	selectors.set("--workspace", workspace);
	selectors.set("--organization", organization);
	result.scope = [...selectors].sort(([a], [b]) => a.localeCompare(b)).flat();
	if (
		ConfiguredLocalExecutorSchema.safeParse(result.executor).success &&
		!configuredExecutor(
			readRoutingPolicy(result.routingConfig),
			result.executor,
		)
	)
		throw new Error(
			`Missing executor definition for ${result.executor}; set --placement-config`,
		);
	return result;
}
