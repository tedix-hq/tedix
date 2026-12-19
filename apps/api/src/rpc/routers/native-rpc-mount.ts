import type { ProviderIdentityMount } from "@tedix/api-contract/schemas/provider-identity-profile";
import {
	type TenantToolPolicyRawMountDescriptor,
	TenantNativeRpcMountSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { getTenantToolPolicyResourceGenerations } from "@tedix/db/queries/tenant-tool-policy/resource-generations";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import type { BaseContext } from "../orpc";

export async function nativeRpcMount(
	context: BaseContext,
	organizationId: string,
	rootAppId: string,
	mountedToolId: string,
) {
	const response = await context.env.MCP_SERVICE.fetch(
		new Request(
			"https://mcp.internal/_internal/tenant-tool-policy/prepare-native",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({ organizationId, rootAppId, mountedToolId }),
			},
		),
	);
	if (!response.ok)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Native tool could not be reviewed",
		);
	const result = (await response.json().catch(() => null)) as {
		descriptor?: unknown;
		descriptorDigest?: unknown;
	} | null;
	const parsed = TenantNativeRpcMountSchema.safeParse(result?.descriptor);
	if (
		!parsed.success ||
		parsed.data.organizationId !== organizationId ||
		parsed.data.rootAppId !== rootAppId ||
		parsed.data.mountedToolId !== mountedToolId ||
		parsed.data.mountAppIds[0] !== rootAppId ||
		parsed.data.mountAppIds.at(-1) !== parsed.data.sourceAppId ||
		(await canonicalDigest(parsed.data)) !== result?.descriptorDigest
	)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Native tool identity could not be verified",
		);
	return parsed.data;
}

export async function resourceGenerationDigest(
	context: BaseContext,
	descriptor:
		| TenantToolPolicyRawMountDescriptor
		| ProviderIdentityMount
		| import("@tedix/api-contract/schemas/tenant-tool-policy").TenantNativeRpcMount,
) {
	return canonicalDigest(
		await getTenantToolPolicyResourceGenerations(context.db, {
			organizationId: descriptor.organizationId,
			appIds: descriptor.mountAppIds,
			toolRowId: descriptor.sourceToolRowId,
			connectionInstanceId:
				"connectionInstanceId" in descriptor
					? (descriptor.connectionInstanceId ?? "")
					: "",
		}),
	);
}
