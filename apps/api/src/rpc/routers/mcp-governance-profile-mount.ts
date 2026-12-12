import { ProviderCredentialSummarySchema } from "@tedix/api-contract/schemas/provider-probe-receipt";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import {
	type ProviderIdentityMount,
	ProviderIdentityMountSchema,
	ProviderIdentityProbeProfileSchema,
	ProviderIdentityProfileSchema,
} from "@tedix/api-contract/schemas/provider-identity-profile";
import {
	type ResolveTenantToolPolicyInput,
	type TenantToolPolicyRawMountDescriptor,
	TenantNativeRpcMountSchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	consumeProviderIdentityPreparation,
	createProviderIdentityPreparation,
	createProviderIdentityProfile as createProviderIdentityProfileQuery,
	getTenantToolPolicyResourceGenerations,
	getProviderIdentityProfile,
	listProviderIdentityProfiles as listProviderIdentityProfilesQuery,
	revokeProviderIdentityProfile as revokeProviderIdentityProfileQuery,
} from "@tedix/db/queries/tenant-tool-policy";
import {
	createProviderProbeReceipt,
	consumeProviderProbeReceipt,
	createProviderProbeResult,
	createMachineProviderProbeResult,
	listMachineProviderProbeResults,
	createMachineProviderProbeAuthorization,
	consumeMachineProviderProbeAuthorization,
} from "@tedix/db/queries/provider-probe-receipts";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import type { BaseContext } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { readGatewayAgentIdentityHeaders } from "../orpc-forwarded-identity";
import {
	hasVerifiedUserScope,
	authOs,
	serviceOs,
	assertGatewayOrganization,
} from "./mcp-governance-context";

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

function sameProfileConnection(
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

async function profileGenerations(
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
	const result = (await response.json()) as {
		descriptor?: unknown;
		descriptorDigest?: unknown;
	};
	const parsed = TenantNativeRpcMountSchema.safeParse(result.descriptor);
	if (
		!parsed.success ||
		parsed.data.organizationId !== organizationId ||
		parsed.data.rootAppId !== rootAppId ||
		parsed.data.mountedToolId !== mountedToolId ||
		parsed.data.mountAppIds[0] !== rootAppId ||
		parsed.data.mountAppIds.at(-1) !== parsed.data.sourceAppId ||
		(await canonicalDigest(parsed.data)) !== result.descriptorDigest
	)
		throw createError(ErrorCodes.FORBIDDEN, "Native tool identity is invalid");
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

export const prepareProviderIdentityProfile =
	authOs.prepareProviderIdentityProfile
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			if (
				context.authType !== "user" ||
				!context.userId ||
				!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an organization owner or admin can review identity profiles",
				);
			if (
				!(await getAppByIdForOrganization(
					context.db,
					input.rootAppId,
					organizationId,
				))
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"App not found in this organization",
				);
			const mount = await profileMount(
				context,
				organizationId,
				input.rootAppId,
				input.mountedToolId,
			);
			const probeMount = await profileMount(
				context,
				organizationId,
				input.rootAppId,
				input.probeMountedToolId,
			);
			if (!sameProfileConnection(mount, probeMount))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Probe and target do not use the same server and connection",
				);
			const profile = ProviderIdentityProbeProfileSchema.parse({
				version: 1,
				operation: probeMount.upstreamOperation,
				selectors: input.selectors,
			});
			const resourceGenerationDigest = await profileGenerations(
				context,
				mount,
				probeMount,
			);
			const profileDigest = await canonicalDigest({
				organizationId,
				mount,
				probeMount,
				profile,
				safetyAttestation: "safe_empty_probe",
				resourceGenerationDigest,
			});
			const preparationId = crypto.randomUUID();
			const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
			await createProviderIdentityPreparation(context.db, {
				id: preparationId,
				organizationId,
				ownerId: context.userId,
				mount,
				probeMount,
				profile,
				profileDigest,
				resourceGenerationDigest,
				expiresAt,
			});
			return {
				preparationId,
				mount,
				probeMount,
				profile,
				profileDigest,
				expiresAt,
			};
		});

export const createProviderIdentityProfile =
	authOs.createProviderIdentityProfile
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			if (
				context.authType !== "user" ||
				!context.userId ||
				!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an organization owner or admin can review identity profiles",
				);
			const prepared = await consumeProviderIdentityPreparation(context.db, {
				id: input.preparationId,
				organizationId,
				ownerId: context.userId,
				profileDigest: input.expectedProfileDigest,
				now: new Date().toISOString(),
			});
			if (!prepared)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Profile review expired or was already used",
				);
			const mount = ProviderIdentityMountSchema.parse(prepared.mount);
			const probeMount = ProviderIdentityMountSchema.parse(prepared.probeMount);
			const profile = ProviderIdentityProbeProfileSchema.parse(
				prepared.profile,
			);
			const freshMount = await profileMount(
				context,
				organizationId,
				mount.rootAppId,
				mount.mountedToolId,
			);
			const freshProbe = await profileMount(
				context,
				organizationId,
				probeMount.rootAppId,
				probeMount.mountedToolId,
			);
			const generations = await profileGenerations(
				context,
				freshMount,
				freshProbe,
			);
			const digest = await canonicalDigest({
				organizationId,
				mount: freshMount,
				probeMount: freshProbe,
				profile,
				safetyAttestation: input.safetyAttestation,
				resourceGenerationDigest: generations,
			});
			if (
				!sameProfileConnection(freshMount, freshProbe) ||
				profile.operation !== freshProbe.upstreamOperation ||
				digest !== prepared.profileDigest ||
				generations !== prepared.resourceGenerationDigest
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Profile or connection changed since review",
				);
			const row = await createProviderIdentityProfileQuery(context.db, {
				id: crypto.randomUUID(),
				organizationId,
				mount: freshMount,
				probeMount: freshProbe,
				profile,
				safetyAttestation: input.safetyAttestation,
				profileDigest: digest,
				resourceGenerationDigest: generations,
				createdBy: context.userId,
				createdAt: new Date().toISOString(),
			});
			return { profile: ProviderIdentityProfileSchema.parse(row) };
		});

export const listProviderIdentityProfiles = authOs.listProviderIdentityProfiles
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => ({
		items: (
			await listProviderIdentityProfilesQuery(context.db, requireOrgId(context))
		).map((row) => ProviderIdentityProfileSchema.parse(row)),
	}));

export const revokeProviderIdentityProfile =
	authOs.revokeProviderIdentityProfile
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			if (
				context.authType !== "user" ||
				!context.userId ||
				!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an organization owner or admin can revoke identity profiles",
				);
			const row = await revokeProviderIdentityProfileQuery(context.db, {
				organizationId,
				id: input.id,
				now: new Date().toISOString(),
			});
			if (!row)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Active identity profile not found",
				);
			return { profile: ProviderIdentityProfileSchema.parse(row) };
		});

export const resolveProviderIdentityProfile =
	serviceOs.resolveProviderIdentityProfile.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const row = await getProviderIdentityProfile(context.db, input);
			if (!row || row.revokedAt) return { profile: null };
			const parsed = ProviderIdentityProfileSchema.safeParse(row);
			if (!parsed.success) return { profile: null };
			const {
				mount,
				probeMount,
				profile,
				safetyAttestation,
				resourceGenerationDigest,
			} = parsed.data;
			const current = await profileGenerations(context, mount, probeMount);
			if (
				!sameProfileConnection(mount, probeMount) ||
				profile.operation !== probeMount.upstreamOperation ||
				current !== resourceGenerationDigest ||
				(await canonicalDigest({
					organizationId: input.organizationId,
					mount,
					probeMount,
					profile,
					safetyAttestation,
					resourceGenerationDigest,
				})) !== row.profileDigest
			)
				return { profile: null };
			return { profile: parsed.data };
		},
	);

export const probeProviderIdentityProfile = authOs.probeProviderIdentityProfile
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const result = await probeReviewedProviderIdentity(context, {
			organizationId,
			profileId: input.profileId,
			exampleArgs: input.exampleArgs,
		});
		const resultReceiptId = crypto.randomUUID();
		await createProviderProbeResult(context.db, {
			id: resultReceiptId,
			organizationId,
			actorUserId: context.userId!,
			profileId: result.profile.id,
			profileDigest: result.profile.profileDigest,
			argsDigest: await canonicalDigest(input.exampleArgs),
			accountRevisionDigest: result.accountRevisionDigest,
			expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
		});
		return {
			resultReceiptId,
			...(result.credentialSummary
				? { credentialSummary: result.credentialSummary }
				: {}),
		};
	});

export const redeemProviderIdentityProbe =
	serviceOs.redeemProviderIdentityProbe.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const receipt = await consumeProviderProbeReceipt(context.db, {
			id: input.receiptId,
			organizationId: input.organizationId,
			argsDigest: await canonicalDigest(input.exampleArgs),
			now: new Date().toISOString(),
		});
		if (
			!receipt ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				receipt.actorUserId,
			))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Provider probe authorization expired or was already used",
			);
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			receipt.profileId,
		);
		if (
			!profile ||
			profile.profileDigest !== receipt.profileDigest ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"The reviewed provider profile changed or was revoked",
			);
		return {
			actorUserId: receipt.actorUserId,
			profileId: profile.id,
			exampleArgs: input.exampleArgs,
			verifiedScopes: ["connections.execute"] as ["connections.execute"],
		};
	});

export const recordMachineProviderProbe =
	serviceOs.recordMachineProviderProbe.handler(async ({ input, context }) => {
		// withServiceAuth does not copy these headers; withAuth does.
		readGatewayAgentIdentityHeaders(context);
		await assertGatewayOrganization(context, input.organizationId);
		if (
			context.authType !== "service-binding" ||
			context.externalAgentPrincipalId !== input.principalId ||
			context.externalAgentSessionId !== input.sessionId ||
			context.externalAgentClientRecordId !== input.clientRecordId
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine proof must match the gateway-verified caller",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId: input.organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			clientRecordId: input.clientRecordId,
			now: new Date().toISOString(),
		});
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			input.profileId,
		);
		if (
			!active ||
			active.credential.mcpServerId !== input.mcpServerId ||
			!profile ||
			profile.profileDigest !== input.profileDigest ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session or reviewed profile is unavailable",
			);
		const receiptId = crypto.randomUUID();
		await createMachineProviderProbeResult(context.db, {
			id: receiptId,
			organizationId: input.organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			clientRecordId: input.clientRecordId,
			clientId: input.clientId,
			mcpServerId: input.mcpServerId,
			profileId: profile.id,
			profileDigest: profile.profileDigest,
			argsDigest: await canonicalDigest(input.exampleArgs),
			accountRevisionDigest: input.accountRevisionDigest,
			expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
		});
		return { receiptId };
	});

export const listMachineProviderProbes = authOs.listMachineProviderProbes
	.use(AUTHZ.settingsWrite)
	.handler(async ({ context }) => {
		const organizationId = requireOrgId(context);
		if (
			context.authType !== "user" ||
			!context.userId ||
			context.user?.sub !== context.userId ||
			!(await isActiveOwnerOrAdmin(context, organizationId, context.userId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an organization owner or admin can review machine proofs",
			);
		const rows = await listMachineProviderProbeResults(context.db, {
			organizationId,
			now: new Date().toISOString(),
		});
		return {
			items: rows.map(
				({
					id,
					profileId,
					principalId,
					sessionId,
					clientRecordId,
					expiresAt,
				}) => ({
					id,
					profileId,
					principalId,
					sessionId,
					clientRecordId,
					expiresAt,
				}),
			),
		};
	});

export const prepareMachineIdentityProbe =
	serviceOs.prepareMachineIdentityProbe.handler(async ({ input, context }) => {
		// withServiceAuth does not copy these headers; withAuth does.
		readGatewayAgentIdentityHeaders(context);
		const organizationId = requireOrgId(context);
		const principalId = context.externalAgentPrincipalId,
			sessionId = context.externalAgentSessionId,
			clientRecordId = context.externalAgentClientRecordId;
		const clientId = context.headers.get(
				"X-Tedix-External-Agent-OAuth-Client-Id",
			),
			mcpServerId = context.headers.get("X-Tedix-External-Agent-Mcp-Server-Id");
		if (
			context.authType !== "service-binding" ||
			context.serviceBindingAuthorization?.source !== "mcp-tool" ||
			!principalId ||
			!sessionId ||
			!clientRecordId ||
			!clientId ||
			!mcpServerId ||
			clientId.length > 300 ||
			mcpServerId.length > 300 ||
			!context.tediScopes?.includes("connections.execute")
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A verified machine tool caller with connections.execute is required",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId,
			principalId,
			sessionId,
			clientRecordId,
			now: new Date().toISOString(),
		});
		const profile = await currentProbeProfile(
			context,
			organizationId,
			input.profileId,
		);
		if (
			!active ||
			active.credential.mcpServerId !== mcpServerId ||
			!profile ||
			!(await isActiveOwnerOrAdmin(context, organizationId, profile.createdBy))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session or reviewed profile is unavailable",
			);
		const receiptId = crypto.randomUUID();
		await createMachineProviderProbeAuthorization(context.db, {
			id: receiptId,
			organizationId,
			principalId,
			sessionId,
			clientRecordId,
			clientId,
			mcpServerId,
			profileId: profile.id,
			profileDigest: profile.profileDigest,
			argsDigest: await canonicalDigest(input.exampleArgs),
			expiresAt: new Date(Date.now() + 30_000).toISOString(),
		});
		const response = await context.env.MCP_SERVICE.fetch(
			new Request(
				"https://mcp.internal/_internal/tenant-tool-policy/probe-machine",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Service-Binding": "true",
					},
					body: JSON.stringify({
						organizationId,
						receiptId,
						exampleArgs: input.exampleArgs,
					}),
				},
			),
		);
		if (!response.ok)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The machine identity could not be verified",
			);
		const result = (await response.json()) as { receiptId?: unknown };
		if (
			typeof result.receiptId !== "string" ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				result.receiptId,
			)
		)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The machine identity could not be verified",
			);
		return { receiptId: result.receiptId };
	});

export const redeemMachineIdentityProbe =
	serviceOs.redeemMachineIdentityProbe.handler(async ({ input, context }) => {
		await assertGatewayOrganization(context, input.organizationId);
		const receipt = await consumeMachineProviderProbeAuthorization(context.db, {
			id: input.receiptId,
			organizationId: input.organizationId,
			argsDigest: await canonicalDigest(input.exampleArgs),
			now: new Date().toISOString(),
		});
		if (!receipt)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine probe authorization expired or was already used",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId: input.organizationId,
			principalId: receipt.principalId,
			sessionId: receipt.sessionId,
			clientRecordId: receipt.clientRecordId,
			now: new Date().toISOString(),
		});
		const profile = await currentProbeProfile(
			context,
			input.organizationId,
			receipt.profileId,
		);
		if (
			!active ||
			active.credential.mcpServerId !== receipt.mcpServerId ||
			!profile ||
			profile.profileDigest !== receipt.profileDigest ||
			!(await isActiveOwnerOrAdmin(
				context,
				input.organizationId,
				profile.createdBy,
			))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session or reviewed profile changed",
			);
		return {
			principalId: receipt.principalId,
			sessionId: receipt.sessionId,
			clientRecordId: receipt.clientRecordId,
			clientId: receipt.clientId,
			mcpServerId: receipt.mcpServerId,
			profileId: receipt.profileId,
			exampleArgs: input.exampleArgs,
		};
	});
