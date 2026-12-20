import type { ProviderIdentityMount } from "@tedix/api-contract/schemas/provider-identity-profile";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { currentProbeProfile, profileMount } from "./profile-mount-identity";

export async function requireMachinePolicyReviewer(
	context: BaseContext,
	organizationId: string,
) {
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
	return owner;
}

export async function requireReviewedPolicyProfile(
	context: BaseContext,
	organizationId: string,
	profileId: string,
) {
	const profile = await currentProbeProfile(context, organizationId, profileId);
	if (
		!profile ||
		!(await isActiveOwnerOrAdmin(context, organizationId, profile.createdBy))
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"The reviewed identity profile is unavailable",
		);
	return profile;
}

export async function requireUnchangedProfileMount(
	context: BaseContext,
	organizationId: string,
	reviewedMount: ProviderIdentityMount,
	changedMessage: string,
) {
	const fresh = await profileMount(
		context,
		organizationId,
		reviewedMount.rootAppId,
		reviewedMount.mountedToolId,
	);
	if ((await canonicalDigest(fresh)) !== (await canonicalDigest(reviewedMount)))
		throw createError(ErrorCodes.BAD_REQUEST, changedMessage);
	return fresh;
}

export async function requireEnabledPolicySourceTool(
	context: BaseContext,
	organizationId: string,
	mount: Pick<
		ProviderIdentityMount,
		"sourceToolRowId" | "sourceAppId" | "sourceToolId"
	>,
	notFoundMessage = "Source tool not found in this organization",
) {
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
		throw createError(ErrorCodes.NOT_FOUND, notFoundMessage);
	return tool;
}
