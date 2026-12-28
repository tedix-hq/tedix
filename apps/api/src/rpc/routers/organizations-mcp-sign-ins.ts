/** Human Connect sign-in revocation and multi-org consent procedures. */
import { organizationsContract } from "@tedix/api-contract/contracts/organizations";
import { osAudit } from "../os-audit";
import { ORGANIZATION_SETTINGS_AUDIT } from "../settings-audit";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	disableHumanMcpAuthorization,
	listHumanMcpSignIns,
	listOrganizationMcpSignIns,
	revokeHumanMcpSignIn,
	revokeOrganizationMcpSignIn,
} from "../../lib/human-mcp-sign-ins";
import {
	revokeHumanMcpConsent,
	stageHumanMcpConsent,
	getHumanMcpConsentOptions,
} from "../../lib/human-mcp-consent";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import {
	requireAdminOrOwner,
	requireOrganizationAccess,
} from "./organizations-base";
import { authedOrganizationsOs as baseAuthedOrganizationsOs } from "./organizations-base";

const authedOrganizationsOs = baseAuthedOrganizationsOs.use(
	osAudit(ORGANIZATION_SETTINGS_AUDIT, organizationsContract),
);

/**
 * Every live sign-in the signed-in person holds, one row per grant revision.
 * Bound to the caller's own Descope subject; no organization scope required.
 */
export const listMcpSignInsContract = authedOrganizationsOs.listMcpSignIns
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Lists only the authenticated human subject's own Connect sign-ins.",
			},
			"mcp:apps.read",
		),
	)
	.handler(async ({ input, context }) => {
		if (context.authType !== "user" || !context.user?.sub)
			throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
		return listHumanMcpSignIns(context.db, context.user.sub, input);
	});

/** Revoke exactly one of the caller's own sign-ins; sibling revisions survive. */
export const revokeMcpSignInContract = authedOrganizationsOs.revokeMcpSignIn
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Revokes only one grant revision owned by the authenticated human subject.",
			},
			"mcp:apps.write",
		),
	)
	.handler(async ({ input, context }) => {
		if (context.authType !== "user" || !context.user?.sub)
			throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
		const revision = await revokeHumanMcpSignIn(
			context.db,
			context.env,
			context.user.sub,
			input,
		);
		if (!revision)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Sign-in not found or already ended",
			);
		return { revision };
	});

/** Admin read: every member sign-in that selects this organization. */
export const listOrganizationMcpSignInsContract =
	authedOrganizationsOs.listOrganizationMcpSignIns
		.use(AUTHZ.settingsRead)
		.handler(async ({ input, context }) => {
			requireOrganizationAccess(context, input.organizationId);
			requireAdminOrOwner(context);
			const organization = await getOrganizationById(
				context.db,
				input.organizationId,
			);
			if (!organization)
				throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
			return listOrganizationMcpSignIns(context.db, organization, input);
		});

/** Admin revoke: one member sign-in that still selects this organization. */
export const revokeOrganizationMcpSignInContract =
	authedOrganizationsOs.revokeOrganizationMcpSignIn
		.use(AUTHZ.settingsWrite)
		.handler(async ({ input, context }) => {
			requireOrganizationAccess(context, input.organizationId);
			requireAdminOrOwner(context);
			const organization = await getOrganizationById(
				context.db,
				input.organizationId,
			);
			if (!organization)
				throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
			const revision = await revokeOrganizationMcpSignIn(
				context.db,
				context.env,
				organization,
				input.descopeUserId,
				input,
			);
			if (!revision)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Sign-in not found, already ended, or not selecting this organization",
				);
			return { revision };
		});

export const disableMcpAuthorizationContract =
	authedOrganizationsOs.disableMcpAuthorization
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Disables only the authenticated human subject's exact stored Connect revision.",
				},
				"mcp:apps.write",
			),
		)
		.handler(async ({ input, context }) => {
			if (context.authType !== "user" || !context.user?.sub)
				throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
			const revision = await disableHumanMcpAuthorization(
				context.db,
				context.env,
				context.user.sub,
				input,
			);
			if (!revision)
				throw createError(
					ErrorCodes.CONFLICT,
					"Authorization changed or unavailable. Refresh and try again.",
				);
			return { revision };
		});

export const stageHumanMcpConsentContract =
	authedOrganizationsOs.stageMultiOrgMcpConsent
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"The handler binds this consent decision to the authenticated human subject and verified Connect client.",
				},
				"mcp:apps.write",
			),
		)
		.handler(async ({ input, context }) => {
			if (context.authType !== "user" || !context.user?.sub) {
				throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
			}
			let revision: string | null;
			try {
				revision = await stageHumanMcpConsent(
					context.db,
					context.env,
					context.user.sub,
					input,
				);
			} catch {
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Consent verification is temporarily unavailable",
				);
			}
			if (!revision)
				throw createError(ErrorCodes.FORBIDDEN, "Consent selection invalid");
			return { revision };
		});

export const getMcpConsentOptionsContract =
	authedOrganizationsOs.getMcpConsentOptions
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Reads only the signed-in human subject's exact verified OAuth client and resource consent choices.",
				},
				"profile",
			),
		)
		.handler(async ({ input, context }) => {
			if (context.authType !== "user" || !context.user?.sub)
				throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
			const options = await getHumanMcpConsentOptions(
				context.db,
				context.env,
				context.user.sub,
				input,
			);
			if (!options)
				throw createError(ErrorCodes.FORBIDDEN, "Connect client invalid");
			return options;
		});

export const revokeHumanMcpConsentContract =
	authedOrganizationsOs.revokeMultiOrgMcpConsent
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"The handler revokes only the authenticated human subject's current Connect consent selection.",
				},
				"mcp:apps.write",
			),
		)
		.handler(async ({ input, context }) => {
			if (context.authType !== "user" || !context.user?.sub) {
				throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
			}
			let revision: string | null;
			try {
				revision = await revokeHumanMcpConsent(
					context.db,
					context.env,
					context.user.sub,
					input,
				);
			} catch {
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Consent revocation is temporarily unavailable",
				);
			}
			if (!revision)
				throw createError(ErrorCodes.FORBIDDEN, "Connect client invalid");
			return { revision };
		});
