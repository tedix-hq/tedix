import { ProviderCredentialSummarySchema } from "@tedix/api-contract/schemas/provider-probe-receipt";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import {
	type ProviderIdentityMount,
	ProviderIdentityMountSchema,
	ProviderIdentityProfileSchema,
} from "@tedix/api-contract/schemas/provider-identity-profile";
import type {
	ResolveTenantToolPolicyInput,
	TenantToolPolicyRawMountDescriptor,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { getProviderIdentityProfile } from "@tedix/db/queries/tenant-tool-policy/identity-profiles";
import { getTenantToolPolicyResourceGenerations } from "@tedix/db/queries/tenant-tool-policy/resource-generations";
import { createProviderProbeReceipt } from "@tedix/db/queries/provider-probe-receipts";
import { isActiveOwnerOrAdmin } from "../org-membership";
import type { BaseContext } from "../orpc";
import { hasVerifiedUserScope } from "./mcp-governance-context";

export async function profileMount(
	context: BaseContext,
	organizationId: string,
	rootAppId: string,
	mountedToolId: string,
): Promise<ProviderIdentityMount> {
	const response = await context.env.MCP_SERVICE.fetch(
		new Request(
			"https://mcp.internal/_internal/tenant-tool-policy/prepare-profile",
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
			"Tool identity could not be reviewed",
		);
	const result = (await response.json()) as {
		descriptor?: unknown;
		descriptorDigest?: unknown;
	};
	const parsed = ProviderIdentityMountSchema.safeParse(result.descriptor);
	if (
		!parsed.success ||
		parsed.data.organizationId !== organizationId ||
		parsed.data.rootAppId !== rootAppId ||
		parsed.data.mountedToolId !== mountedToolId ||
		parsed.data.mountAppIds[0] !== rootAppId ||
		parsed.data.mountAppIds.at(-1) !== parsed.data.sourceAppId ||
		new Set(parsed.data.mountAppIds).size !== parsed.data.mountAppIds.length ||
		(await canonicalDigest(parsed.data)) !== result.descriptorDigest
	)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Tool identity could not be verified",
		);
	return parsed.data;
}

export function sameProfileConnection(
	mount: ProviderIdentityMount,
	probe: ProviderIdentityMount,
) {
	return (
		mount.organizationId === probe.organizationId &&
		mount.rootAppId === probe.rootAppId &&
		mount.sourceAppId === probe.sourceAppId &&
		mount.endpointDigest === probe.endpointDigest &&
		mount.authBindingDigest === probe.authBindingDigest &&
		mount.upstreamOperation !== probe.upstreamOperation &&
		probe.acceptsEmptyArguments &&
		mount.providerId === probe.providerId &&
		mount.connectionScope === probe.connectionScope &&
		(mount.credentialPreference ?? null) ===
			(probe.credentialPreference ?? null) &&
		(mount.connectionInstanceId ?? null) ===
			(probe.connectionInstanceId ?? null)
	);
}

export async function profileGenerations(
	context: BaseContext,
	mount: ProviderIdentityMount,
	probe: ProviderIdentityMount,
) {
	const vector = (value: ProviderIdentityMount) =>
		getTenantToolPolicyResourceGenerations(context.db, {
			organizationId: value.organizationId,
			appIds: value.mountAppIds,
			toolRowId: value.sourceToolRowId,
			connectionInstanceId: value.connectionInstanceId ?? "",
		});
	return canonicalDigest({
		mount: await vector(mount),
		probe: await vector(probe),
	});
}

export async function currentProbeProfile(
	context: BaseContext,
	organizationId: string,
	id: string,
) {
	const row = await getProviderIdentityProfile(context.db, {
		organizationId,
		id,
	});
	if (!row || row.revokedAt) return null;
	const parsed = ProviderIdentityProfileSchema.safeParse(row);
	if (!parsed.success) return null;
	const {
		mount,
		probeMount,
		profile,
		safetyAttestation,
		resourceGenerationDigest,
	} = parsed.data;
	if (
		!sameProfileConnection(mount, probeMount) ||
		profile.operation !== probeMount.upstreamOperation ||
		(await profileGenerations(context, mount, probeMount)) !==
			resourceGenerationDigest ||
		(await canonicalDigest({
			organizationId,
			mount,
			probeMount,
			profile,
			safetyAttestation,
			resourceGenerationDigest,
		})) !== row.profileDigest
	)
		return null;
	return parsed.data;
}

/** Probe only with a current authenticated owner and an exact reviewed profile. */
export async function probeReviewedProviderIdentity(
	context: BaseContext,
	input: {
		organizationId: string;
		profileId: string;
		exampleArgs: ResolveTenantToolPolicyInput["args"];
	},
) {
	const actor = context.userId;
	if (
		context.authType !== "user" ||
		!actor ||
		context.organizationId !== input.organizationId ||
		context.user?.sub !== actor ||
		!hasVerifiedUserScope(context, "connections.execute") ||
		!(await isActiveOwnerOrAdmin(context, input.organizationId, actor))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An active owner or admin with a verified connections.execute grant is required",
		);
	const profile = await currentProbeProfile(
		context,
		input.organizationId,
		input.profileId,
	);
	if (
		!profile ||
		!(await isActiveOwnerOrAdmin(
			context,
			input.organizationId,
			profile.createdBy,
		))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The reviewed provider profile is unavailable",
		);
	const receiptId = crypto.randomUUID();
	await createProviderProbeReceipt(context.db, {
		id: receiptId,
		organizationId: input.organizationId,
		actorUserId: actor,
		profileId: profile.id,
		profileDigest: profile.profileDigest,
		argsDigest: await canonicalDigest(input.exampleArgs),
		expiresAt: new Date(Date.now() + 30_000).toISOString(),
	});
	const response = await context.env.MCP_SERVICE.fetch(
		new Request(
			"https://mcp.internal/_internal/tenant-tool-policy/probe-profile",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					organizationId: input.organizationId,
					receiptId,
					exampleArgs: input.exampleArgs,
				}),
			},
		),
	);
	if (!response.ok)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The reviewed provider identity could not be verified",
		);
	const result = (await response.json()) as {
		accountRevisionDigest?: unknown;
		credentialSummary?: unknown;
	};
	if (
		typeof result.accountRevisionDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(result.accountRevisionDigest)
	)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The reviewed provider identity could not be verified",
		);
	const current = await currentProbeProfile(
		context,
		input.organizationId,
		profile.id,
	);
	if (
		!current ||
		current.profileDigest !== profile.profileDigest ||
		!(await isActiveOwnerOrAdmin(context, input.organizationId, actor)) ||
		!(await isActiveOwnerOrAdmin(
			context,
			input.organizationId,
			current.createdBy,
		))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Provider profile or owner changed during verification",
		);
	const summary = ProviderCredentialSummarySchema.safeParse(
		result.credentialSummary,
	);
	return {
		profile: current,
		accountRevisionDigest: result.accountRevisionDigest,
		...(summary.success ? { credentialSummary: summary.data } : {}),
	};
}

/** Resolve only a digest of the selected account; never return its token. */
export async function ownerReviewedAccountDigest(
	context: BaseContext,
	descriptor: TenantToolPolicyRawMountDescriptor,
	args: ResolveTenantToolPolicyInput["args"],
) {
	if (
		context.authType !== "user" ||
		!context.userId ||
		context.user?.sub !== context.userId ||
		!hasVerifiedUserScope(context, "connections.execute")
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A verified connections.execute grant is required to review this account",
		);
	if (
		descriptor.mountAppIds[0] !== descriptor.rootAppId ||
		descriptor.mountAppIds.at(-1) !== descriptor.sourceAppId ||
		new Set(descriptor.mountAppIds).size !== descriptor.mountAppIds.length
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The tool mount path could not be verified",
		);
	const org = await getOrganizationById(context.db, descriptor.organizationId);
	if (!org?.descopeTenantId)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization connection is unavailable",
		);
	const headers = new Headers(context.headers);
	headers.set("X-Tedix-Mcp-Tool-Id", descriptor.sourceToolId);
	const { resolveCredentialChain } =
		await import("./connections/policy-resolution");
	const result = await resolveCredentialChain(
		{ ...context, headers },
		{
			organizationId: descriptor.organizationId,
			descopeTenantId: org.descopeTenantId,
			providerId: descriptor.providerId,
			scopes: descriptor.requestedScopes,
			scope: "tenant",
			connectionInstanceId: descriptor.connectionInstanceId,
			callerUserId: context.userId,
			delegatedToolUse: { appId: descriptor.sourceAppId, arguments: args },
		},
	);
	const selected = result.selectedCredential;
	if (
		selected.scope !== "tenant" ||
		selected.organizationId !== descriptor.organizationId ||
		selected.providerId !== descriptor.providerId ||
		selected.connectionInstanceId !== descriptor.connectionInstanceId ||
		!selected.accountRevisionDigest
	)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The selected account could not be verified",
		);
	return selected.accountRevisionDigest;
}
