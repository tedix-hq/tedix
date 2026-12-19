import {
	TenantToolPolicyBoundDescriptorSchema,
	TenantToolPolicySchema,
} from "@tedix/api-contract/schemas/tenant-tool-policy";
import { resolveAuthorizedExternalAgentMcpSession } from "@tedix/db/queries/external-agent-identity/mcp-credentials";
import { consumeMachineProviderProbeResult } from "@tedix/db/queries/provider-probe-receipts";
import {
	replaceTenantToolPolicy,
	revokeTenantToolPolicy as revokeTenantToolPolicyQuery,
} from "@tedix/db/queries/tenant-tool-policy/policies";
import { consumeTenantToolPolicyPreparation } from "@tedix/db/queries/tenant-tool-policy/preparations";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { authOs } from "./mcp-governance-context";
import { nativeRpcMount, resourceGenerationDigest } from "./native-rpc-mount";
import {
	currentProbeProfile,
	profileMount,
	probeReviewedProviderIdentity,
} from "./profile-mount-identity";

export const createTenantToolPolicy = authOs.createTenantToolPolicy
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
				"Only an organization owner or admin can change tool policies",
			);
		const preparation = await consumeTenantToolPolicyPreparation(context.db, {
			id: input.preparationId,
			organizationId,
			ownerId: context.userId,
			descriptorDigest: input.expectedDescriptorDigest,
			now: new Date().toISOString(),
		});
		if (!preparation)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tool review expired or was already used; prepare it again",
			);
		if (
			!preparation.exampleArgsDigest ||
			(await canonicalDigest(input.exampleArgs)) !==
				preparation.exampleArgsDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Example arguments changed; prepare the rule again",
			);
		const reviewed = TenantToolPolicyBoundDescriptorSchema.safeParse(
			preparation.descriptor,
		);
		if (!reviewed.success)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Review a user or machine identity before saving this rule",
			);
		const descriptor = reviewed.data;
		const mount = descriptor.mount;
		if (
			mount.organizationId !== organizationId ||
			(await canonicalDigest(descriptor)) !== preparation.descriptorDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Prepared tool identity is invalid",
			);
		const tool = await getToolByIdForOrganization(context.db, {
			organizationId,
			toolId: mount.sourceToolRowId,
		});
		if (!tool || tool.appId !== mount.sourceAppId || !tool.enabled)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Enabled tool not found in this organization",
			);
		const toolDigest = await canonicalDigest(tool);
		if (
			!preparation.sourceToolDigest ||
			toolDigest !== preparation.sourceToolDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tool changed since review; prepare it again",
			);
		if (descriptor.kind === "native_rpc") {
			if (
				descriptor.ownerUserId !== context.userId ||
				(await canonicalDigest(
					await nativeRpcMount(
						context,
						organizationId,
						mount.rootAppId,
						mount.mountedToolId,
					),
				)) !== (await canonicalDigest(mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Native tool changed since review; prepare it again",
				);
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId,
					principalId: descriptor.subject.principalId,
					sessionId: descriptor.reviewSessionId,
					clientRecordId: descriptor.reviewClientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (
				!active ||
				active.credential.mcpServerId !== descriptor.subject.mcpServerId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Reviewed machine session is no longer active",
				);
		} else if (descriptor.kind === "machine") {
			if (
				descriptor.ownerUserId !== context.userId ||
				!input.machineConfirmationReceiptId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A fresh machine confirmation and the reviewing owner are required",
				);
			const currentProfile = await currentProbeProfile(
				context,
				organizationId,
				descriptor.profileId,
			);
			if (
				!currentProfile ||
				currentProfile.profileDigest !== descriptor.profileDigest ||
				!(await isActiveOwnerOrAdmin(
					context,
					organizationId,
					currentProfile.createdBy,
				))
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The reviewed identity profile is unavailable",
				);
			const confirmation = await consumeMachineProviderProbeResult(context.db, {
				id: input.machineConfirmationReceiptId,
				organizationId,
				profileId: descriptor.profileId,
				profileDigest: descriptor.profileDigest,
				argsDigest: await canonicalDigest(input.exampleArgs),
				now: new Date().toISOString(),
			});
			if (
				!confirmation ||
				confirmation.principalId !== descriptor.subject.principalId ||
				confirmation.mcpServerId !== descriptor.subject.mcpServerId ||
				confirmation.accountRevisionDigest !==
					descriptor.accountRevisionDigest ||
				(descriptor.subject.scope === "session" &&
					(confirmation.sessionId !== descriptor.subject.sessionId ||
						confirmation.clientRecordId !== descriptor.subject.clientRecordId ||
						confirmation.clientId !== descriptor.subject.clientId))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Machine identity or account changed; verify it again",
				);
			const active = await resolveAuthorizedExternalAgentMcpSession(
				context.db,
				{
					organizationId,
					principalId: confirmation.principalId,
					sessionId: confirmation.sessionId,
					clientRecordId: confirmation.clientRecordId,
					now: new Date().toISOString(),
				},
			);
			if (!active || active.credential.mcpServerId !== confirmation.mcpServerId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Machine session is no longer active",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				mount.rootAppId,
				mount.mountedToolId,
			);
			if (
				(await canonicalDigest(fresh)) !== (await canonicalDigest(mount)) ||
				(await canonicalDigest(currentProfile.mount)) !==
					(await canonicalDigest(mount))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tool connection changed since review; prepare it again",
				);
		} else {
			if (descriptor.actorUserId !== context.userId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The identity verification belongs to another requester",
				);
			const fresh = await profileMount(
				context,
				organizationId,
				mount.rootAppId,
				mount.mountedToolId,
			);
			if ((await canonicalDigest(fresh)) !== (await canonicalDigest(mount)))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Tool connection changed since review; prepare it again",
				);
			const rechecked = await probeReviewedProviderIdentity(context, {
				organizationId,
				profileId: descriptor.profileId,
				exampleArgs: input.exampleArgs,
			});
			if (
				rechecked.profile.profileDigest !== descriptor.profileDigest ||
				rechecked.accountRevisionDigest !== descriptor.accountRevisionDigest
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Connection account changed since review; prepare it again",
				);
		}
		const generations = await resourceGenerationDigest(context, mount);
		if (
			!preparation.resourceGenerationDigest ||
			generations !== preparation.resourceGenerationDigest
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Tool dependencies changed since review; prepare it again",
			);
		const ruleDigest = await canonicalDigest({
			organizationId,
			appId: tool.appId,
			rootAppId: mount.rootAppId,
			mountedToolId: mount.mountedToolId,
			toolRowId: tool.id,
			toolDigest,
			mountDigest: preparation.descriptorDigest,
			resourceGenerationDigest: generations,
			policySet: input.policySet,
		});
		const newRow = {
			id: crypto.randomUUID(),
			organizationId,
			appId: tool.appId,
			rootAppId: mount.rootAppId,
			mountedToolId: mount.mountedToolId,
			toolRowId: tool.id,
			toolDigest,
			mountDescriptor: descriptor,
			mountDigest: preparation.descriptorDigest,
			resourceGenerationDigest: generations,
			ruleDigest,
			predicate: input.policySet.rules[0]!.predicate,
			effect: input.policySet.rules[0]!.effect,
			policySet: input.policySet,
			createdBy: context.userId,
			createdAt: new Date().toISOString(),
		};
		const row = await replaceTenantToolPolicy(
			context.db,
			newRow,
			input.expectedRevisionId ?? null,
			input.regrantRevoked === true,
			input.recoverDeleted === true,
		);
		if (!row)
			throw createError(
				ErrorCodes.CONFLICT,
				"This rule changed or was revoked. Review the current revision before replacing it.",
			);
		return { policy: TenantToolPolicySchema.parse(row) };
	});

export const revokeTenantToolPolicy = authOs.revokeTenantToolPolicy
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
				"Only an organization owner or admin can change tool policies",
			);
		const row = await revokeTenantToolPolicyQuery(
			context.db,
			{ organizationId, id: input.id },
			new Date().toISOString(),
		);
		if (!row)
			throw createError(ErrorCodes.NOT_FOUND, "Active tool policy not found");
		return { policy: TenantToolPolicySchema.parse(row) };
	});
