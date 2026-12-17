/** Human MCP authorizations, multi-org consent and CLI workspace bootstrap procedures. */
import { ORPCError } from "@orpc/server";
import { osAudit } from "../os-audit";
import { ORGANIZATION_SETTINGS_AUDIT } from "../settings-audit";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import { createDbSession } from "@tedix/db/client";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import {
	getMcpConsentResource,
	listMcpConsentGrantClientsForTenant,
} from "@tedix/db/queries/mcp-consent";
import { listMcpInboundClientAttempts } from "@tedix/db/queries/mcp-inbound-client-attempts";
import {
	getOrganizationById,
	getOrganizationBySlug,
} from "@tedix/db/queries/organizations";
import {
	isClientIdMetadataDocumentUrl,
	McpInboundClientPolicySchema,
	type InboundClientInventoryItem,
} from "@tedix/api-contract/schemas/mcp-grant";
import { evaluateInboundClientPolicy } from "../../lib/mcp-inbound-client-policy";
import { revokeMcpInstallation } from "../../lib/revoke-mcp-installation";
import {
	listHumanMcpAuthorizations,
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
import { verifyHumanMcpGrant } from "../../lib/human-mcp-grant-verify";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { CLIENT_ERROR_CODES, createError, ErrorCodes } from "../orpc";
import { withServiceAuth } from "../orpc-forwarded-identity";
import {
	gatewayUrl,
	requireAdminOrOwner,
	requireOrganizationAccess,
} from "./organizations-base";
import {
	organizationsOs,
	authedOrganizationsOs as baseAuthedOrganizationsOs,
} from "./organizations-base";

const authedOrganizationsOs = baseAuthedOrganizationsOs.use(
	osAudit(ORGANIZATION_SETTINGS_AUDIT),
);

export const listMcpAuthorizationsContract =
	authedOrganizationsOs.listMcpAuthorizations
		.use(
			withAuthorization(
				{
					handlerOwnedUserAuthorization:
						"Lists only the authenticated human subject's Connect authorizations.",
				},
				"mcp:apps.read",
			),
		)
		.handler(async ({ input, context }) => {
			if (context.authType !== "user" || !context.user?.sub)
				throw createError(ErrorCodes.FORBIDDEN, "Human sign-in required");
			return listHumanMcpAuthorizations(
				context.db,
				context.env,
				context.user.sub,
				{ ...input, organizationId: context.organizationId },
			);
		});
/**
 * The admin inventory behind the inbound client policy editor: active Connect
 * grants selecting this organization plus recorded policy decisions, each
 * judged against the policy stored now. Both reads are bound to the caller's
 * own organization; no person is named.
 */
export const listInboundClientInventoryContract =
	authedOrganizationsOs.listInboundClientInventory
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
			const [grants, attempts] = await Promise.all([
				organization.descopeTenantId
					? listMcpConsentGrantClientsForTenant(
							context.db,
							organization.descopeTenantId,
						)
					: Promise.resolve([]),
				listMcpInboundClientAttempts(context.db, organization.id),
			]);
			const stored = organization.metadata?.mcpInboundClientPolicy;
			const parsed =
				stored === undefined || stored === null
					? null
					: McpInboundClientPolicySchema.safeParse(stored);
			const items = new Map<string, InboundClientInventoryItem>();
			const item = (mcpServerId: string, clientId: string) => {
				const key = JSON.stringify([mcpServerId, clientId]);
				let found = items.get(key);
				if (!found) {
					const verdict = evaluateInboundClientPolicy(stored, {
						mcpServerId,
						clientId,
					});
					found = {
						mcpServerId,
						serverSlug: null,
						clientId,
						clientName: null,
						clientKind: isClientIdMetadataDocumentUrl(clientId)
							? "cimd"
							: "opaque",
						connectedPeople: 0,
						lastGrantedAt: null,
						lastAttempt: null,
						listed: verdict.listed,
						allowedNow: verdict.allowed,
					};
					items.set(key, found);
				}
				return found;
			};
			for (const row of grants) {
				const found = item(row.mcpServerId, row.clientId);
				found.connectedPeople = Number(row.people);
				// SQLite CURRENT_TIMESTAMP is UTC without a zone; report it as ISO.
				found.lastGrantedAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(
					row.lastGrantedAt,
				)
					? `${row.lastGrantedAt.replace(" ", "T")}.000Z`
					: row.lastGrantedAt;
			}
			for (const row of attempts) {
				const found = item(row.mcpServerId, row.clientId);
				found.clientName = row.clientName;
				found.lastAttempt = {
					stage: row.lastStage,
					mode: row.lastMode,
					allowed: row.lastAllowed,
					at: row.lastSeenAt,
					attempts: row.attemptCount,
					denied: row.deniedCount,
				};
			}
			const servers = [
				...new Set([...items.values()].map((i) => i.mcpServerId)),
			];
			const slugs = new Map(
				await Promise.all(
					servers.map(
						async (id) =>
							[
								id,
								(await getMcpConsentResource(context.db, { mcpServerId: id }))
									?.slug ?? null,
							] as const,
					),
				),
			);
			for (const found of items.values())
				found.serverSlug = slugs.get(found.mcpServerId) ?? null;
			return {
				policy: parsed?.success ? parsed.data : null,
				policyInvalid: parsed !== null && !parsed.success,
				items: [...items.values()].sort((a, b) =>
					(b.lastAttempt?.at ?? b.lastGrantedAt ?? "").localeCompare(
						a.lastAttempt?.at ?? a.lastGrantedAt ?? "",
					),
				),
			};
		});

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

export const revokeMcpInstallationContract =
	organizationsOs.revokeMcpInstallation
		.use(withServiceAuth)
		.use(osAudit(ORGANIZATION_SETTINGS_AUDIT))
		.handler(async ({ input, context }) => {
			try {
				const primary = {
					db: isD1CoreStore(context.env)
						? createDbSession(context.env.DB, null, "first-primary").db
						: coreDb(context.env),
				};
				return await revokeMcpInstallation(primary.db, context.env, input);
			} catch (error) {
				if (error instanceof ORPCError && CLIENT_ERROR_CODES.has(error.code))
					throw error;
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Could not end this agent's sign-in. Its local connection was kept; try Remove again.",
				);
			}
		});

/** Internal authorization read used only after the MCP edge validates OAuth. */
export const verifyHumanMcpGrantContract =
	organizationsOs.verifyMultiOrgMcpGrant
		.use(withServiceAuth)
		.handler(async ({ input, context }) => {
			// A replica may still allow an installation just removed on the
			// primary, so the primary answers first. The request's own session
			// (replica-first for this path) is the fallback while the primary
			// cannot answer. Inventory rows for clients the allowlist does not
			// admit are written after the response; the decision never waits.
			const d1 = isD1CoreStore(context.env);
			const options = {
				defer: context.waitUntil,
				...(d1 ? { replicaDb: () => context.db } : {}),
			};
			const primary = {
				db: d1
					? createDbSession(context.env.DB, null, "first-primary").db
					: coreDb(context.env),
			};
			return verifyHumanMcpGrant(primary.db, context.env, input, options);
		});

/**
 * Public, exact-slug bootstrap for CLI OAuth.
 *
 * The response is deliberately limited to the organization's public name/slug
 * and public MCP resource URL. It does not reveal membership, internal ids, or
 * the Descope tenant id, and OAuth plus the gateway still enforce membership.
 */
export const resolveCliWorkspaceContract =
	organizationsOs.resolveCliWorkspace.handler(async ({ input, context }) => {
		const org = await getOrganizationBySlug(context.db, input.slug);
		if (!org) {
			throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
		}
		const gateways = await getOrganizationAggregatorGateways(context.db, [
			org.id,
		]);
		const gateway = gateways.get(org.id);
		if (!gateway) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Organization MCP gateway is not provisioned",
			);
		}
		return {
			slug: org.slug,
			name: org.name,
			gatewayUrl: gatewayUrl(
				gateway,
				context.env.ENVIRONMENT,
				context.env.MCP_URL,
			),
		};
	});
