/** Human MCP authorizations, inbound client inventory and CLI workspace bootstrap procedures. */
import { ORPCError } from "@orpc/server";
import { osAudit } from "../os-audit";
import { ORGANIZATION_SETTINGS_AUDIT } from "../settings-audit";
import { coreDb, isD1CoreStore } from "@tedix/db/core-store/scope";
import { createDbSession } from "@tedix/db/client";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { listMcpConsentGrantClientsForTenant } from "@tedix/db/queries/mcp-consent/grants";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import { listMcpInboundClientAttempts } from "@tedix/db/queries/mcp-inbound-client-attempts";
import {
	getOrganizationById,
	getOrganizationBySlug,
} from "@tedix/db/queries/organizations/records";
import {
	isClientIdMetadataDocumentUrl,
	McpInboundClientPolicySchema,
	type InboundClientInventoryItem,
} from "@tedix/api-contract/schemas/mcp-grant";
import { evaluateInboundClientPolicy } from "../../lib/mcp-inbound-client-policy";
import { revokeMcpInstallation } from "../../lib/revoke-mcp-installation";
import { listHumanMcpAuthorizations } from "../../lib/human-mcp-sign-ins";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { CLIENT_ERROR_CODES, createError, ErrorCodes } from "../orpc";
import { withServiceAuth } from "../service-auth";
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

export {
	listMcpSignInsContract,
	revokeMcpSignInContract,
	listOrganizationMcpSignInsContract,
	revokeOrganizationMcpSignInContract,
	disableMcpAuthorizationContract,
	stageHumanMcpConsentContract,
	getMcpConsentOptionsContract,
	revokeHumanMcpConsentContract,
} from "./organizations-mcp-sign-ins";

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
