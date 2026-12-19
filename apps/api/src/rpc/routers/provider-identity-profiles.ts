import { ProviderIdentityProfileSchema } from "@tedix/api-contract/schemas/provider-identity-profile";
import { listProviderIdentityProfiles as listProviderIdentityProfilesQuery } from "@tedix/db/queries/tenant-tool-policy/identity-profiles";
import {
	createProviderProbeResult,
	listMachineProviderProbeResults,
} from "@tedix/db/queries/provider-probe-receipts";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { AUTHZ } from "../orpc-authorization";
import { authOs } from "./mcp-governance-context";
import { probeReviewedProviderIdentity } from "./profile-mount-identity";

export const listProviderIdentityProfiles = authOs.listProviderIdentityProfiles
	.use(AUTHZ.settingsRead)
	.handler(async ({ context }) => ({
		items: (
			await listProviderIdentityProfilesQuery(context.db, requireOrgId(context))
		).map((row) => ProviderIdentityProfileSchema.parse(row)),
	}));

export const probeProviderIdentityProfile = authOs.probeProviderIdentityProfile
	.use(AUTHZ.settingsWrite)
	.handler(async ({ input, context }) => {
		const { userId } = context;
		if (context.authType !== "user" || !userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"A signed-in user is required to probe a provider identity",
			);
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
			actorUserId: userId,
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
