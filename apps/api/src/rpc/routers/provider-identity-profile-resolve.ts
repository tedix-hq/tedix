import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import { ProviderIdentityProfileSchema } from "@tedix/api-contract/schemas/provider-identity-profile";
import {
	getProviderIdentityProfile,
	revokeProviderIdentityProfile as revokeProviderIdentityProfileQuery,
} from "@tedix/db/queries/tenant-tool-policy/identity-profiles";
import { consumeProviderProbeReceipt } from "@tedix/db/queries/provider-probe-receipts";
import { requireOrgId } from "../org-scope";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { AUTHZ } from "../orpc-authorization";
import {
	authOs,
	serviceOs,
	assertGatewayOrganization,
} from "./mcp-governance-context";
import {
	currentProbeProfile,
	profileGenerations,
	sameProfileConnection,
} from "./profile-mount-identity";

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
