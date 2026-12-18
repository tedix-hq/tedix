import { sha256Hex } from "@tedix/worker-kit/crypto";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppTool } from "./server-context";

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (isRecord(value)) {
		const result: Record<string, unknown> = Object.create(null);
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) result[key] = canonicalize(value[key]);
		}
		return result;
	}
	return value;
}

export function tenantPolicyDescriptorDigest(
	descriptor: unknown,
): Promise<string> {
	return sha256Hex(JSON.stringify(canonicalize(descriptor)));
}

export function tenantPolicyEffectiveToolDigest(
	tool: AppTool,
): Promise<string> {
	return tenantPolicyDescriptorDigest({
		config: tool.config,
		inputSchema: tool.inputSchema,
		annotations: tool.annotations,
		meta: tool.meta,
		writeCapability: tool.writeCapability,
		actionType: tool.actionType,
		sensitiveData: tool.sensitiveData,
		publicEgress: tool.publicEgress,
		authRequired: tool.authRequired ?? false,
		visibility: tool.visibility ?? "public",
	});
}

/** Compare only presentation-independent mount data; connection overrides remain bound. */
export function tenantPolicyCrossMountDigest(tool: AppTool): Promise<string> {
	const config = { ...(tool.config ?? {}) };
	delete config._aggregateNamespace;
	delete config._multiOrgOrganizationId;
	delete config._sourceAppId;
	delete config._sourceEmbeddedHostDelegation;
	delete config._sourceAppSlug;
	delete config._sourceAuthRequired;
	delete config._sourceVisibility;
	return tenantPolicyEffectiveToolDigest({ ...tool, config });
}
