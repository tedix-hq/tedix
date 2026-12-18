import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppTool } from "./server-context";
import {
	tenantPolicyDescriptorDigest,
	tenantPolicyEffectiveToolDigest,
} from "./tenant-policy-digest";
import {
	resolveFreshPolicyMount,
	type PrepareMountInput,
} from "./tenant-policy-mount-resolution";

/** A server-produced description; it conveys no authority by itself. */
export interface TenantPolicyMountDescriptor {
	version: 1;
	organizationId: string;
	rootAppId: string;
	sourceAppId: string;
	sourceToolRowId: string;
	sourceToolId: string;
	mountAppIds: string[];
	mountedToolId: string;
	transport: "mcp";
	upstreamOperation: string;
	providerId: string;
	connectionInstanceId: string;
	credentialScope: "tenant";
	requestedScopes: string[];
	effectiveToolDigest: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Build only after a fresh server-owned mount resolution and multi-org selection.
 * Refuse ambiguous credential selection: the vault's named-account path checks
 * the organization, provider and exact instance without a default fallback.
 */
export async function tenantPolicyMountDescriptor(input: {
	organizationId: string;
	rootAppId: string;
	sourceAppId: string;
	sourceToolId: string;
	mountAppIds: string[];
	tool: AppTool;
}): Promise<TenantPolicyMountDescriptor | null> {
	const {
		organizationId,
		rootAppId,
		sourceAppId,
		sourceToolId,
		mountAppIds,
		tool,
	} = input;
	const config = tool.config;
	const auth = isRecord(config?.auth) ? config.auth : null;
	const selectedInstance =
		auth?.connectionInstanceId ?? config?._aggregateConnectionInstanceId;
	const scope = auth?.credentialScope ?? auth?.scope ?? "tenant";
	if (
		!organizationId ||
		!rootAppId ||
		!sourceAppId ||
		!sourceToolId ||
		mountAppIds.length === 0 ||
		mountAppIds.length > 16 ||
		mountAppIds[0] !== rootAppId ||
		mountAppIds.at(-1) !== sourceAppId ||
		new Set(mountAppIds).size !== mountAppIds.length ||
		!tool.id ||
		!tool.toolId ||
		!config ||
		config.transport !== "mcp" ||
		typeof config.mcpToolName !== "string" ||
		!config.mcpToolName ||
		auth?.type !== "connection" ||
		typeof auth.connectionId !== "string" ||
		!auth.connectionId ||
		(auth.scopes !== undefined &&
			(!Array.isArray(auth.scopes) ||
				!auth.scopes.every((item) => typeof item === "string"))) ||
		typeof selectedInstance !== "string" ||
		!UUID.test(selectedInstance) ||
		scope !== "tenant" ||
		(config._sourceAppId !== undefined &&
			config._sourceAppId !== sourceAppId) ||
		(config._multiOrgOrganizationId !== undefined &&
			config._multiOrgOrganizationId !== organizationId)
	)
		return null;
	const effectiveToolDigest = await tenantPolicyEffectiveToolDigest(tool);
	return {
		version: 1,
		organizationId,
		rootAppId,
		sourceAppId,
		sourceToolRowId: tool.id,
		sourceToolId,
		mountAppIds,
		mountedToolId: tool.toolId,
		transport: "mcp",
		upstreamOperation: config.mcpToolName,
		providerId: auth.connectionId,
		connectionInstanceId: selectedInstance,
		credentialScope: "tenant",
		requestedScopes: Array.isArray(auth.scopes)
			? (auth.scopes as string[])
			: [],
		effectiveToolDigest,
	};
}

export async function prepareTenantPolicyMount(
	input: PrepareMountInput,
): Promise<{
	descriptor: TenantPolicyMountDescriptor;
	descriptorDigest: string;
} | null> {
	const resolved = await resolveFreshPolicyMount(input);
	if (!resolved) return null;
	const descriptor = await tenantPolicyMountDescriptor({
		...input,
		...resolved,
	});
	if (!descriptor) return null;
	return {
		descriptor,
		descriptorDigest: await tenantPolicyDescriptorDigest(descriptor),
	};
}

/** Accept only an object schema with no unsupported root constraints. */
export function acceptsEmptyProfileArguments(schema: unknown): boolean {
	if (!isRecord(schema) || schema.type !== "object") return false;
	const known = new Set([
		"$schema",
		"type",
		"properties",
		"required",
		"additionalProperties",
		"title",
		"description",
		"minProperties",
		"maxProperties",
	]);
	if (Object.keys(schema).some((key) => !known.has(key))) return false;
	if (
		schema.$schema !== undefined &&
		schema.$schema !== "https://json-schema.org/draft/2020-12/schema"
	)
		return false;
	if (schema.properties !== undefined && !isRecord(schema.properties))
		return false;
	if (
		isRecord(schema.properties) &&
		Object.values(schema.properties).some(
			(child) => typeof child !== "boolean" && !isRecord(child),
		)
	)
		return false;
	if (
		schema.additionalProperties !== undefined &&
		typeof schema.additionalProperties !== "boolean" &&
		!isRecord(schema.additionalProperties)
	)
		return false;
	if (schema.title !== undefined && typeof schema.title !== "string")
		return false;
	if (
		schema.description !== undefined &&
		typeof schema.description !== "string"
	)
		return false;
	if (
		schema.required !== undefined &&
		(!Array.isArray(schema.required) || schema.required.length !== 0)
	)
		return false;
	if (schema.minProperties !== undefined && schema.minProperties !== 0)
		return false;
	if (
		schema.maxProperties !== undefined &&
		(!Number.isInteger(schema.maxProperties) ||
			(schema.maxProperties as number) < 0)
	)
		return false;
	return true;
}

/** Review data only; profile identity is not an authorization decision. */
export async function prepareTenantIdentityProfileMount(
	input: PrepareMountInput,
) {
	const resolved = await resolveFreshPolicyMount(input);
	if (!resolved) return null;
	const { tool, sourceAppId, sourceToolId, mountAppIds } = resolved;
	const config = tool.config;
	const auth = isRecord(config?.auth) ? config.auth : null;
	const scope = auth?.credentialScope ?? auth?.scope ?? "tenant";
	const instance =
		auth?.connectionInstanceId ?? config?._aggregateConnectionInstanceId;
	if (
		!config ||
		config.transport !== "mcp" ||
		typeof config.mcpServerUrl !== "string" ||
		!config.mcpServerUrl ||
		typeof config.mcpToolName !== "string" ||
		!config.mcpToolName ||
		auth?.type !== "connection" ||
		typeof auth.connectionId !== "string" ||
		!auth.connectionId ||
		(scope !== "tenant" && scope !== "user" && scope !== "hybrid") ||
		(instance !== undefined &&
			(typeof instance !== "string" || !UUID.test(instance))) ||
		(auth.scopes !== undefined &&
			(!Array.isArray(auth.scopes) ||
				!auth.scopes.every((item) => typeof item === "string"))) ||
		(auth.credentialPreference !== undefined &&
			auth.credentialPreference !== "user-first" &&
			auth.credentialPreference !== "tenant-first")
	)
		return null;
	const descriptor = {
		version: 1 as const,
		organizationId: input.organizationId,
		rootAppId: input.rootAppId,
		mountAppIds,
		sourceAppId,
		sourceToolRowId: tool.id,
		sourceToolId,
		mountedToolId: tool.toolId,
		transport: "mcp" as const,
		upstreamOperation: config.mcpToolName,
		endpointDigest: await sha256Hex(config.mcpServerUrl),
		acceptsEmptyArguments: acceptsEmptyProfileArguments(tool.inputSchema),
		authBindingDigest: await tenantPolicyDescriptorDigest({
			auth,
			aggregateLabel: config._aggregateConnectionLabel,
			forwardedQueryParams: config._forwardedQueryParams,
			headers: config.headers,
			connectionInstanceId: instance,
		}),
		effectiveToolDigest: await tenantPolicyEffectiveToolDigest(tool),
		providerId: auth.connectionId,
		connectionScope: scope,
		...(auth.credentialPreference
			? { credentialPreference: auth.credentialPreference }
			: {}),
		...(instance ? { connectionInstanceId: instance } : {}),
		requestedScopes: Array.isArray(auth.scopes)
			? (auth.scopes as string[])
			: [],
	};
	return {
		descriptor,
		descriptorDigest: await tenantPolicyDescriptorDigest(descriptor),
	};
}

/** Prepare an owner-reviewable RPC mount from fresh authoritative rows. */
export async function prepareTenantNativePolicyMount(input: PrepareMountInput) {
	const resolved = await resolveFreshPolicyMount(input);
	if (
		!resolved ||
		resolved.tool.enabled === false ||
		resolved.tool.config?.transport !== "rpc" ||
		typeof resolved.tool.config.endpoint !== "string" ||
		!resolved.tool.config.endpoint
	)
		return null;
	const descriptor = {
		version: 1 as const,
		organizationId: input.organizationId,
		rootAppId: input.rootAppId,
		mountAppIds: resolved.mountAppIds,
		sourceAppId: resolved.sourceAppId,
		sourceToolRowId: resolved.tool.id,
		sourceToolId: resolved.sourceToolId,
		mountedToolId: resolved.tool.toolId,
		transport: "rpc" as const,
		endpoint: resolved.tool.config.endpoint,
		effectiveToolDigest: await tenantPolicyEffectiveToolDigest(resolved.tool),
	};
	return {
		descriptor,
		descriptorDigest: await tenantPolicyDescriptorDigest(descriptor),
	};
}
