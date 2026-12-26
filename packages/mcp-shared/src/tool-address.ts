import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { validateUrl } from "@tedix/ssrf-guard";

/** MCP tool metadata naming why a listed tool's address cannot be called. */
export const TOOL_ADDRESS_PROBLEM_META = "com.tedix/addressProblem";

type AddressConfig = Pick<
	ToolConfig,
	| "baseUrl"
	| "endpoint"
	| "staticParams"
	| "paramMap"
	| "runtimeOnlyParams"
	| "pathParamCase"
>;

export interface ToolAddressOptions {
	/** Local development may call http and Tedix-owned hosts. */
	isDev: boolean;
}

/** Path characters only: no query, fragment or encoded text. `:` marks a path input. */
const SAFE_ENDPOINT_RE = /^[a-zA-Z0-9_\-/.:]+$/;

/** Join a base address and an endpoint with exactly one slash. */
export function joinToolAddress(baseUrl: string, endpoint: string): string {
	return `${baseUrl.replace(/\/+$/, "")}/${endpoint.replace(/^\/+/, "")}`;
}

/** Why no call of this tool can reach its address, or null when one can. */
export function toolAddressProblem(
	config: { baseUrl?: unknown; endpoint?: unknown },
	{ isDev }: ToolAddressOptions,
): string | null {
	const { baseUrl, endpoint } = config;
	if (typeof baseUrl !== "string" || !baseUrl)
		return "No baseUrl configured for external transport";
	if (typeof endpoint !== "string") return "No endpoint configured";
	if (endpoint.includes("..")) return "Invalid endpoint path";
	const endpointTemplate = endpoint.replace(
		/\{[a-zA-Z_][\w-]*\}/g,
		"path_parameter",
	);
	if (endpoint !== "" && !SAFE_ENDPOINT_RE.test(endpointTemplate))
		return "Invalid endpoint path characters";
	// Only endpoints take inputs, so a placeholder here would be sent as text.
	if (/[{}]/.test(baseUrl))
		return "Invalid external URL: the base address still has a placeholder";
	// The endpoint would land in the query or fragment instead of the path.
	if (/[?#]/.test(baseUrl))
		return "Invalid external URL: the base address must not have a query or fragment";
	// In dev, also allow tedix-owned hosts so external tools can reach our own
	// tunneled services. Private and loopback IPs are always blocked.
	const allow = { allowHttp: isDev, allowInternalHosts: isDev };
	const blocked =
		validateUrl(baseUrl, allow) ??
		validateUrl(joinToolAddress(baseUrl, endpointTemplate), allow);
	return blocked ? `Invalid external URL: ${blocked}` : null;
}

export type ResolvedToolAddress =
	| {
			/** The endpoint with its path inputs filled in. */
			endpoint: string;
			/** Provider inputs left after the path took its own. */
			params: Record<string, unknown>;
	  }
	| { error: string };

/**
 * The address one call goes to, or why it cannot be called. Approval gates and
 * the call itself share this, so nobody approves a call that cannot be sent.
 */
export function resolveToolAddress(
	config: AddressConfig,
	input: Record<string, unknown>,
	options: ToolAddressOptions,
): ResolvedToolAddress {
	const problem = toolAddressProblem(config, options);
	if (problem) return { error: problem };
	const endpoint = config.endpoint ?? "";

	const params: Record<string, unknown> = { ...config.staticParams };
	if (config.paramMap) {
		for (const [inputKey, targetKey] of Object.entries(config.paramMap)) {
			const value = input[inputKey];
			if (value !== undefined) params[targetKey] = value;
		}
	} else {
		Object.assign(params, input);
	}

	// Signed host constraints and other runtime-only inputs belong to Tedix
	// policy, not the provider's REST contract. Remove them before any path,
	// header, query, or body projection can forward them.
	if (Array.isArray(config.runtimeOnlyParams))
		for (const name of config.runtimeOnlyParams) delete params[name];

	// OpenAPI uses {parameter-name}; hand-authored tools also use :paramName.
	// Consumed path params leave the params object so they don't appear in query string or body.
	let resolvedEndpoint = endpoint;
	for (const match of endpoint.matchAll(
		/\{([a-zA-Z_][\w-]*)\}|:([a-zA-Z_]\w*)/g,
	)) {
		const name = (match[1] ?? match[2]) as string;
		const value = params[name];
		if (value !== undefined && value !== null) {
			const caseRule = config.pathParamCase?.[name];
			const pathValue =
				caseRule === "lower"
					? String(value).toLowerCase()
					: caseRule === "upper"
						? String(value).toUpperCase()
						: String(value);
			if (pathValue === "" || pathValue === "." || pathValue === "..")
				return { error: `Invalid REST path parameter: ${name}` };
			resolvedEndpoint = resolvedEndpoint.replace(
				match[0],
				encodeURIComponent(pathValue),
			);
			delete params[name];
		} else if (match[1]) {
			return { error: `Missing REST path parameter: ${name}` };
		}
	}
	return { endpoint: resolvedEndpoint, params };
}

/**
 * Why a call must be refused before anyone is asked to approve it: its tool
 * has an address of its own and that address cannot be called.
 */
export function uncallableAddress(
	config: unknown,
	input: Record<string, unknown>,
	options: ToolAddressOptions,
): string | null {
	if (!isRecord(config) || config.transport !== "external") return null;
	const address = resolveToolAddress(config as AddressConfig, input, options);
	return "error" in address ? address.error : null;
}
