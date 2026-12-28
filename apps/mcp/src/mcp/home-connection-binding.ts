import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	TOOL_ADDRESS_PROBLEM_META,
	toolAddressProblem,
} from "@tedix/mcp-shared/tool-address";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";

export const HOME_CONNECTION_BINDING_META = "com.tedix/homeConnectionBinding";

/** The saved connection selector, without credential material or transport secrets. */
export function homeConnectionBinding(config: object | null | undefined) {
	if (!isRecord(config) || !isRecord(config.auth)) return undefined;
	const { auth } = config;
	if (auth.type !== "connection" || typeof auth.connectionId !== "string")
		return undefined;
	return JSON.stringify([
		config._sourceAppId ?? null,
		auth.connectionId,
		auth.connectionInstanceId ?? config._aggregateConnectionInstanceId ?? null,
		auth.credentialScope ?? auth.scope ?? "tenant",
		auth.credentialPreference ?? null,
		null, // Keep the slot so existing approvals for the same binding remain valid.
		auth.scopes ?? [],
	]);
}

/** Listed-tool facts Home reads before it asks anyone to approve a call. */
export const HOME_CALL_META_KEYS = [
	HOME_CONNECTION_BINDING_META,
	TOOL_ADDRESS_PROBLEM_META,
] as const;

export function homeCallMetadata(
	config: object | null | undefined,
	isDev: boolean,
): Record<string, unknown> {
	const binding = homeConnectionBinding(config);
	// Discovery index rows carry no base address; the full definition does.
	const addressProblem =
		isRecord(config) &&
		config.transport === "external" &&
		!isDiscoveryShardTool(config)
			? toolAddressProblem(config, { isDev })
			: null;
	return {
		...(binding ? { [HOME_CONNECTION_BINDING_META]: binding } : {}),
		...(addressProblem ? { [TOOL_ADDRESS_PROBLEM_META]: addressProblem } : {}),
	};
}
