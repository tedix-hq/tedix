import { canonicalDigest } from "../../lib/blueprint-digest";
import { createError, ErrorCodes } from "../orpc";
import {
	ProviderIdentityMountSchema,
	ProviderIdentityProbeProfileSchema,
	ProviderIdentityProfileSchema,
} from "@tedix/api-contract/schemas/provider-identity-profile";
import {
	consumeProviderIdentityPreparation,
	createProviderIdentityPreparation,
} from "@tedix/db/queries/tenant-tool-policy/identity-preparations";
import {
	createProviderIdentityProfile as createProviderIdentityProfileQuery,
	getProviderIdentityProfile,
	revokeProviderIdentityProfile as revokeProviderIdentityProfileQuery,
} from "@tedix/db/queries/tenant-tool-policy/identity-profiles";
import { consumeProviderProbeReceipt } from "@tedix/db/queries/provider-probe-receipts";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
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
	profileMount,
	sameProfileConnection,
} from "./profile-mount-identity";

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
