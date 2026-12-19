import { toJsonValue } from "@tedix/db/utils/json";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import { TenantToolPolicyRawMountDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import { createTenantToolPolicyPreparation } from "@tedix/db/queries/tenant-tool-policy/preparations";
import {
	consumeProviderProbeResult,
	consumeMachineProviderProbeResult,
} from "@tedix/db/queries/provider-probe-receipts";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { AUTHZ } from "../orpc-authorization";
import { authOs, hasVerifiedUserScope } from "./mcp-governance-context";
import {
	currentProbeProfile,
	ownerReviewedAccountDigest,
	profileMount,
	probeReviewedProviderIdentity,
} from "./profile-mount-identity";
import { nativeRpcMount, resourceGenerationDigest } from "./native-rpc-mount";

export const prepareTenantToolPolicy = authOs.prepareTenantToolPolicy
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
				"Only an organization owner or admin can prepare tool policies",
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
		const response = await context.env.MCP_SERVICE.fetch(
			new Request("https://mcp.internal/_internal/tenant-tool-policy/prepare", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					organizationId,
					rootAppId: input.rootAppId,
					mountedToolId: input.mountedToolId,
				}),
			}),
		);
		if (!response.ok)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The tool could not be prepared for policy review",
			);
		const result = (await response.json()) as {
			descriptor?: unknown;
			descriptorDigest?: unknown;
		};
		const parsed = TenantToolPolicyRawMountDescriptorSchema.safeParse(
			result.descriptor,
		);
		if (
			!parsed.success ||
			parsed.data.organizationId !== organizationId ||
			parsed.data.rootAppId !== input.rootAppId ||
			parsed.data.mountedToolId !== input.mountedToolId ||
			(await canonicalDigest(parsed.data)) !== result.descriptorDigest
		)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The prepared tool identity could not be verified",
			);
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId,
			toolId: parsed.data.sourceToolRowId,
		});
		if (
			!tool ||
			!tool.enabled ||
			tool.appId !== parsed.data.sourceAppId ||
			tool.toolId !== parsed.data.sourceToolId
		)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Source tool not found in this organization",
			);
		const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
		const accountRevisionDigest = await ownerReviewedAccountDigest(
			context,
			parsed.data,
			input.exampleArgs,
		);
		const descriptor = { ...parsed.data, accountRevisionDigest };
		const descriptorDigest = await canonicalDigest(descriptor);
		const preparationId = crypto.randomUUID();
		await createTenantToolPolicyPreparation(context.db, {
			id: preparationId,
			organizationId,
			ownerId: context.userId,
			descriptor,
			descriptorDigest,
			sourceToolDigest: await canonicalDigest(tool),
			exampleArgsDigest: await canonicalDigest(input.exampleArgs),
			resourceGenerationDigest: await resourceGenerationDigest(
				context,
				descriptor,
			),
			expiresAt,
		});
		return {
			preparationId,
			descriptor,
			descriptorDigest,
			expiresAt,
		};
	});

export const prepareHybridTenantToolPolicy =
	authOs.prepareHybridTenantToolPolicy
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const actor = context.userId;
			if (
				context.authType !== "user" ||
				!actor ||
				context.user?.sub !== actor ||
				!hasVerifiedUserScope(context, "connections.execute") ||
				!(await isActiveOwnerOrAdmin(context, organizationId, actor))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A verified owner connection grant is required",
				);
			const profile = await currentProbeProfile(
				context,
				organizationId,
				input.profileId,
			);
			if (
				!profile ||
				!(await isActiveOwnerOrAdmin(
					context,
					organizationId,
					profile.createdBy,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The reviewed identity profile is unavailable",
				);
			const result = await consumeProviderProbeResult(context.db, {
				id: input.resultReceiptId,
				organizationId,
				actorUserId: actor,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				argsDigest: await canonicalDigest(input.exampleArgs),
				now: new Date().toISOString(),
			});
			if (!result)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Identity verification expired or was already used",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				profile.mount.rootAppId,
				profile.mount.mountedToolId,
			);
			if (
				(await canonicalDigest(fresh)) !==
				(await canonicalDigest(profile.mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The tool changed since identity verification",
				);
			const tool = await getToolByIdForOrganization(context.db, {
				organizationId,
				toolId: fresh.sourceToolRowId,
			});
			if (
				!tool ||
				!tool.enabled ||
				tool.appId !== fresh.sourceAppId ||
				tool.toolId !== fresh.sourceToolId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Source tool not found in this organization",
				);
			const descriptor = {
				kind: "profile" as const,
				mount: fresh,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				actorUserId: actor,
				accountRevisionDigest: result.accountRevisionDigest,
			};
			const descriptorDigest = await canonicalDigest(descriptor);
			const preparationId = crypto.randomUUID();
			const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
			await createTenantToolPolicyPreparation(context.db, {
				id: preparationId,
				organizationId,
				ownerId: actor,
				descriptor,
				descriptorDigest,
				sourceToolDigest: await canonicalDigest(tool),
				exampleArgsDigest: await canonicalDigest(input.exampleArgs),
				resourceGenerationDigest: await resourceGenerationDigest(
					context,
					fresh,
				),
				expiresAt,
			});
			return { preparationId, descriptor, descriptorDigest, expiresAt };
		});

export const prepareNativeRpcPolicy = authOs.prepareNativeRpcPolicy
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const organizationId = requireOrgId(context),
			owner = context.userId;
		if (
			context.authType !== "user" ||
			!owner ||
			context.user?.sub !== owner ||
			!(await isActiveOwnerOrAdmin(context, organizationId, owner))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only an active owner or admin can review a machine rule",
			);
		const active = await resolveAuthorizedExternalAgentMcpSession(context.db, {
			organizationId,
			principalId: input.principalId,
			sessionId: input.sessionId,
			clientRecordId: input.clientRecordId,
			now: new Date().toISOString(),
		});
		if (!active)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Machine session is no longer active",
			);
		const mount = await nativeRpcMount(
			context,
			organizationId,
			input.rootAppId,
			input.mountedToolId,
		);
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId,
			toolId: mount.sourceToolRowId,
		});
		if (
			!tool ||
			!tool.enabled ||
			tool.appId !== mount.sourceAppId ||
			tool.toolId !== mount.sourceToolId
		)
			throw createError(ErrorCodes.NOT_FOUND, "Enabled source tool not found");
		const descriptor = {
			kind: "native_rpc" as const,
			mount,
			ownerUserId: owner,
			subject: {
				scope: "principal" as const,
				principalId: active.principal.id,
				mcpServerId: active.credential.mcpServerId,
			},
			reviewSessionId: input.sessionId,
			reviewClientRecordId: input.clientRecordId,
		};
		const descriptorDigest = await canonicalDigest(descriptor),
			preparationId = crypto.randomUUID(),
			expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
		await createTenantToolPolicyPreparation(context.db, {
			id: preparationId,
			organizationId,
			ownerId: owner,
			descriptor: toJsonValue(descriptor),
			descriptorDigest,
			sourceToolDigest: await canonicalDigest(tool),
			exampleArgsDigest: await canonicalDigest(input.exampleArgs),
			resourceGenerationDigest: await resourceGenerationDigest(context, mount),
			expiresAt,
		});
		return { preparationId, descriptor, descriptorDigest, expiresAt };
	});

export const prepareMachineTenantToolPolicy =
	authOs.prepareMachineTenantToolPolicy
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const owner = context.userId;
			if (
				context.authType !== "user" ||
				!owner ||
				context.user?.sub !== owner ||
				!(await isActiveOwnerOrAdmin(context, organizationId, owner))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only an active owner or admin can review a machine rule",
				);
			const profile = await currentProbeProfile(
				context,
				organizationId,
				input.profileId,
			);
			if (
				!profile ||
				!(await isActiveOwnerOrAdmin(
					context,
					organizationId,
					profile.createdBy,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The reviewed identity profile is unavailable",
				);
			const result = await consumeMachineProviderProbeResult(context.db, {
				id: input.resultReceiptId,
				organizationId,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				argsDigest: await canonicalDigest(input.exampleArgs),
				now: new Date().toISOString(),
			});
			if (!result)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Machine verification expired or was already used",
				);
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId,
					principalId: result.principalId,
					sessionId: result.sessionId,
					clientRecordId: result.clientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (!active || active.credential.mcpServerId !== result.mcpServerId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Machine session is no longer active",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				profile.mount.rootAppId,
				profile.mount.mountedToolId,
			);
			if (
				(await canonicalDigest(fresh)) !==
				(await canonicalDigest(profile.mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The tool changed since machine verification",
				);
			const tool = await getToolByIdForOrganization(context.db, {
				organizationId,
				toolId: fresh.sourceToolRowId,
			});
			if (
				!tool ||
				!tool.enabled ||
				tool.appId !== fresh.sourceAppId ||
				tool.toolId !== fresh.sourceToolId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Source tool not found in this organization",
				);
			const subject =
				input.subjectScope === "principal"
					? {
							scope: "principal" as const,
							principalId: result.principalId,
							mcpServerId: result.mcpServerId,
						}
					: {
							scope: "session" as const,
							principalId: result.principalId,
							sessionId: result.sessionId,
							clientRecordId: result.clientRecordId,
							clientId: result.clientId,
							mcpServerId: result.mcpServerId,
						};
			const descriptor = {
				kind: "machine" as const,
				mount: fresh,
				profileId: profile.id,
				profileDigest: profile.profileDigest,
				ownerUserId: owner,
				subject,
				credentialScope: "tenant" as const,
				accountRevisionDigest: result.accountRevisionDigest,
			};
			const descriptorDigest = await canonicalDigest(descriptor),
				preparationId = crypto.randomUUID(),
				expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
			await createTenantToolPolicyPreparation(context.db, {
				id: preparationId,
				organizationId,
				ownerId: owner,
				descriptor: toJsonValue(descriptor),
				descriptorDigest,
				sourceToolDigest: await canonicalDigest(tool),
				exampleArgsDigest: await canonicalDigest(input.exampleArgs),
				resourceGenerationDigest: await resourceGenerationDigest(
					context,
					fresh,
				),
				expiresAt,
			});
			return { preparationId, descriptor, descriptorDigest, expiresAt };
		});
