import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import { McpConfigSchema } from "@tedix/api-contract/schemas/app-mcp-config";
import { deleteMcpServerRegistration } from "../../lib/provider-facts-cache";
import { syncDeclaredConnectionScopes } from "../../services/connection-scope-sync";
import { isPlatformPrincipal } from "@tedix/auth/types";
import type { DbClient } from "@tedix/db/client";
import {
	deleteApp,
	getAppById,
	getAppMetadataJson,
	updateApp,
} from "@tedix/db/queries/app-records";
import { getAppBySlug } from "@tedix/db/queries/apps";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { getDomain } from "../../utils/url-processing";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { AUTHZ, withAuthorization } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { mergeAppMetadataPatch, normalizeAppMetadata } from "./app-metadata";
import { purgeMcpDiscoveryCache } from "./app-discovery-cache";
import { toAppDto } from "./app-dto";
import { linkMetadataAggregateApps } from "./apps-aggregate-links";
import { assertTenantMcpConfigAllowed } from "./apps-mcp-config-policy";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

/**
 * Contract-based update procedure implementation
 * Uses appsContract.update schema enforcement with appId parameter
 */
export const updateAppProcedure = authedAppsOs.update
	.use(AUTHZ.appsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			appId,
			openaiChallengeToken,
			name,
			slug,
			description,
			primaryDomain,
			logoUrl,
			visibility,
			metadata,
		} = input;

		const orgId = requireOrgId(context);
		// Platform-admin principals (User JWT with platform-admin role, or API key
		// with platform:admin scope) can update apps in any org — needed to
		// configure a customer's aggregator (e.g. provision a tenant's skills
		// surface) during onboarding. Scoped callers fall through to the same-org
		// check. Mirrors deleteAppProcedure. The tenant mcpConfig guard below is
		// already skipped for platform principals.
		const existingApp = isPlatformPrincipal(context)
			? ((await getAppById(db, appId)) ??
				(() => {
					throw createError(ErrorCodes.NOT_FOUND, "App not found");
				})())
			: await requireAppForOrg(db, orgId, appId);

		// Build update payload with only provided fields
		const updatePayload: Partial<{
			openaiChallengeToken: string | null;
			name: string;
			slug: string;
			description: string | null;
			primaryDomain: string | null;
			logoUrl: string | null;
			visibility: "public" | "private" | "disabled";
			metadata: AppMetadata;
		}> = {};

		if (openaiChallengeToken !== undefined) {
			updatePayload.openaiChallengeToken = openaiChallengeToken;
		}
		if (name !== undefined) updatePayload.name = name;
		if (slug !== undefined) {
			// Check if new slug is available
			if (slug !== existingApp.slug) {
				const existingBySlug = await getAppBySlug(db, slug);
				if (existingBySlug) {
					throw createError(
						ErrorCodes.CONFLICT,
						`App with slug "${slug}" already exists`,
					);
				}
			}
			updatePayload.slug = slug;
		}
		if (description !== undefined) updatePayload.description = description;
		if (primaryDomain !== undefined) {
			updatePayload.primaryDomain = primaryDomain
				? getDomain(primaryDomain)
				: null;
		}
		if (logoUrl !== undefined) updatePayload.logoUrl = logoUrl;
		if (visibility !== undefined) updatePayload.visibility = visibility;
		let mcpConfigChanged = false;
		if (metadata !== undefined) {
			// Deep-merge metadata so partial updates (e.g. { mcpConfig: { codeMode: true } })
			// don't wipe existing fields. Top-level keys are shallow-merged; mcpConfig and blogConfig are deep-merged.
			//
			// `connectionProviderId: null` is the one supported removal sentinel;
			// mergeAppMetadataPatch consumes it and clears the complete binding.
			// Other keys keep ordinary merge semantics and never infer deletion.
			const existing = getAppMetadataJson(existingApp) ?? {};
			// Apps link by id: stamp every aggregate entry with its target's appId.
			const linkedMetadata = await linkMetadataAggregateApps(db, metadata);
			const incoming = normalizeAppMetadata(linkedMetadata);
			mcpConfigChanged = incoming.mcpConfig !== undefined;
			// Tenant callers cannot set platform-managed mcpConfig keys or aggregate
			// apps outside their org / the tedix platform org. (Audit #6/#7.)
			await assertTenantMcpConfigAllowed(db, context, orgId, {
				mcpConfig: incoming.mcpConfig as Record<string, unknown> | undefined,
			});
			const mergedMetadata = mergeAppMetadataPatch(existing, linkedMetadata);
			warnGuidanceSkillAppsMismatch(
				mergedMetadata,
				`${existingApp.slug} (${existingApp.id})`,
			);
			updatePayload.metadata = mergedMetadata;
		}

		const updatedApp = await updateApp(db, appId, updatePayload);

		if (!updatedApp) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to update app",
			);
		}

		console.log(`[Update] Updated app: ${updatedApp.name} (${appId})`);

		if (mcpConfigChanged) {
			await purgeMcpDiscoveryCache(context.env, appId, [
				existingApp,
				updatedApp,
			]);
			const config = McpConfigSchema.parse(
				getAppMetadataJson(updatedApp)?.mcpConfig ?? {},
			);
			if (
				metadata?.mcpConfig &&
				[
					"connectionProviderId",
					"connectionScopes",
					"aggregateApps",
					"toolScopes",
				].some((key) => Object.hasOwn(metadata.mcpConfig!, key)) &&
				(config.connectionProviderId ||
					config.aggregateApps?.some((entry) => entry.connectionProviderId))
			) {
				await syncDeclaredConnectionScopes({
					db,
					env: context.env,
					config,
					appSlug: updatedApp.slug,
					syncProviderDefaults: isPlatformPrincipal(context),
					dryRun: false,
				});
			}
		}

		const appMetadata = getAppMetadataJson(updatedApp);

		invalidateKernelContextCache(
			context,
			updatedApp.organizationId,
			"app.updated",
		);
		return toAppDto(updatedApp, { metadata: appMetadata ?? null });
	});

// UUID pattern used to distinguish ID from slug
const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve an app by UUID or slug, scoped to the caller's org.
 * Throws NOT_FOUND or FORBIDDEN if the app cannot be accessed.
 */
async function requireAppByIdOrSlug(
	db: DbClient,
	orgId: string,
	appIdOrSlug: string,
) {
	const app = UUID_RE.test(appIdOrSlug)
		? await getAppById(db, appIdOrSlug)
		: await getAppBySlug(db, appIdOrSlug);

	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, "App not found");
	}
	if (!app.organizationId || app.organizationId !== orgId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You do not have access to this app",
		);
	}
	return app;
}

/**
 * Get app by ID or slug — MCP/Code Mode friendly variant of getApp.
 * Accepts a UUID or a human-readable slug so tedis can call get_app without
 * the ToolHandler security override corrupting the lookup.
 */
export const getByIdOrSlugProcedure = authedAppsOs.getByIdOrSlug
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appIdOrSlug } = input;
		const orgId = requireOrgId(context);

		const app = await requireAppByIdOrSlug(db, orgId, appIdOrSlug);
		const metadata = normalizeAppMetadata(getAppMetadataJson(app));

		return toAppDto(app, { metadata });
	});

/**
 * Update app by ID or slug — MCP/Code Mode friendly variant of updateAppProcedure.
 * Resolves the app by UUID or slug first, then applies the same update logic.
 */
export const updateByIdOrSlugProcedure = authedAppsOs.updateByIdOrSlug
	.use(AUTHZ.appsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			appIdOrSlug,
			openaiChallengeToken,
			name,
			slug,
			description,
			primaryDomain,
			logoUrl,
			visibility,
			metadata,
		} = input;

		const orgId = requireOrgId(context);
		const existingApp = await requireAppByIdOrSlug(db, orgId, appIdOrSlug);
		const appId = existingApp.id;

		const updatePayload: Partial<{
			openaiChallengeToken: string | null;
			name: string;
			slug: string;
			description: string | null;
			primaryDomain: string | null;
			logoUrl: string | null;
			visibility: "public" | "private" | "disabled";
			metadata: AppMetadata;
		}> = {};

		if (openaiChallengeToken !== undefined) {
			updatePayload.openaiChallengeToken = openaiChallengeToken;
		}
		if (name !== undefined) updatePayload.name = name;
		if (slug !== undefined) {
			if (slug !== existingApp.slug) {
				const existingBySlug = await getAppBySlug(db, slug);
				if (existingBySlug) {
					throw createError(
						ErrorCodes.CONFLICT,
						`App with slug "${slug}" already exists`,
					);
				}
			}
			updatePayload.slug = slug;
		}
		if (description !== undefined) updatePayload.description = description;
		if (primaryDomain !== undefined) {
			updatePayload.primaryDomain = primaryDomain
				? getDomain(primaryDomain)
				: null;
		}
		if (logoUrl !== undefined) updatePayload.logoUrl = logoUrl;
		if (visibility !== undefined) updatePayload.visibility = visibility;
		let mcpConfigChanged = false;
		if (metadata !== undefined) {
			const existing = getAppMetadataJson(existingApp) ?? {};
			// Apps link by id: stamp every aggregate entry with its target's appId.
			const linkedMetadata = await linkMetadataAggregateApps(db, metadata);
			const incoming = normalizeAppMetadata(linkedMetadata);
			mcpConfigChanged = incoming.mcpConfig !== undefined;
			// Tenant callers cannot set platform-managed mcpConfig keys or aggregate
			// apps outside their org / the tedix platform org. (Audit #6/#7.)
			await assertTenantMcpConfigAllowed(db, context, orgId, {
				mcpConfig: incoming.mcpConfig as Record<string, unknown> | undefined,
			});
			const mergedMetadata = mergeAppMetadataPatch(existing, linkedMetadata);
			warnGuidanceSkillAppsMismatch(
				mergedMetadata,
				`${existingApp.slug} (${existingApp.id})`,
			);
			updatePayload.metadata = mergedMetadata;
		}

		const updatedApp = await updateApp(db, appId, updatePayload);

		if (!updatedApp) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to update app",
			);
		}

		console.log(`[Update] Updated app: ${updatedApp.name} (${appId})`);

		if (mcpConfigChanged) {
			await purgeMcpDiscoveryCache(context.env, appId, [
				existingApp,
				updatedApp,
			]);
		}

		const appMetadata = getAppMetadataJson(updatedApp);

		invalidateKernelContextCache(
			context,
			updatedApp.organizationId,
			"app.updated",
		);
		return toAppDto(updatedApp, { metadata: appMetadata ?? null });
	});

/**
 * Contract-based delete procedure implementation
 * Uses appsContract.delete schema enforcement with appId parameter
 */
export const deleteAppProcedure = authedAppsOs.delete
	.use(withAuthorization("apps:delete", "apps:delete"))
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		// Deleting an app cascades its tools, assignments and AIH MCP server.
		// The OS asks for its exact name; authorization and tenant ownership
		// remain enforced here for every caller.
		// Platform-admin principals (User JWT with platform-admin role, or API key
		// with platform:admin scope) can delete apps in any org. Scoped callers
		// fall through to the same-org check.
		const app = isPlatformPrincipal(context)
			? ((await getAppById(db, appId)) ??
				(() => {
					throw createError(ErrorCodes.NOT_FOUND, "App not found");
				})())
			: await requireAppForOrg(db, requireOrgId(context), appId);
		// Cascade-delete the AIH MCP server (if registered) so we don't leak
		// Descope resources on offboarding. Non-blocking — D1 deletion proceeds
		// regardless. Backfill via admin if needed.
		const descopeResourceId =
			(
				getAppMetadataJson(app) as {
					mcpConfig?: { descopeResourceId?: string };
				} | null
			)?.mcpConfig?.descopeResourceId ?? null;
		if (descopeResourceId) {
			try {
				await deleteMcpServerRegistration(
					{
						DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
					},
					descopeResourceId,
				);
			} catch (error) {
				console.warn(
					`[Delete] Failed to delete Descope AIH MCP server ${descopeResourceId} (non-blocking)`,
					{ exception: safeExceptionTopology(error) },
				);
			}
		}

		const deleted = await deleteApp(db, appId);
		if (!deleted) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to delete app",
			);
		}

		invalidateKernelContextCache(context, app.organizationId, "app.deleted");
		console.log(`[Delete] Removed app: ${app.name} (${appId})`);

		// Audit cross-org app deletion — platform-admin operation against the
		// TARGET org. Same-org deletes are routine and skip audit (already
		// covered by request logs).
		if (app.organizationId && app.organizationId !== context.organizationId) {
			const { emitAuditEvent, auditActor } = await import("../audit-helpers");
			const actor = auditActor(context);
			await emitAuditEvent(db, {
				organizationId: app.organizationId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "app.deleted_cross_org",
				resourceType: "app",
				resourceId: appId,
				metadata: {
					...actor.actorMetadata,
					slug: app.slug,
					name: app.name,
					descopeResourceId,
					callerOrgId: context.organizationId,
				},
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});
		}

		return {
			success: true as const,
			message: `App "${app.name}" deleted successfully`,
		};
	});

/**
 * Warn (don't reject) if guidanceSkillApps contains a slug that doesn't match
 * any aggregateApps entry. Materialized project apps should be referenced by
 * their explicit aggregate slug (for example "firecrawl-tedix").
 */
function warnGuidanceSkillAppsMismatch(
	metadata: unknown,
	appLabel: string,
): void {
	if (!metadata || typeof metadata !== "object") return;
	const mcpConfig = (metadata as Record<string, unknown>).mcpConfig;
	if (!mcpConfig || typeof mcpConfig !== "object") return;
	const mc = mcpConfig as Record<string, unknown>;
	const guidance = mc.guidanceSkillApps;
	const aggregates = mc.aggregateApps;
	if (!Array.isArray(guidance) || guidance.length === 0) return;
	if (!Array.isArray(aggregates) || aggregates.length === 0) return;

	const aggregateSlugs = new Set<string>();
	for (const entry of aggregates) {
		if (entry && typeof entry === "object") {
			const slug = (entry as Record<string, unknown>).slug;
			if (typeof slug === "string") aggregateSlugs.add(slug);
		}
	}

	const unknown: string[] = [];
	for (const g of guidance) {
		if (typeof g !== "string") continue;
		if (aggregateSlugs.has(g)) continue;
		// Tolerate base-slug form: any aggregate slug that contains g as a hyphen-bounded segment.
		const matchesBase = [...aggregateSlugs].some(
			(s) =>
				s === g ||
				s.startsWith(`${g}-`) ||
				s.endsWith(`-${g}`) ||
				s.includes(`-${g}-`),
		);
		if (!matchesBase) unknown.push(g);
	}

	if (unknown.length > 0) {
		console.warn(
			`[apps.update] guidanceSkillApps for ${appLabel} contains slugs not present in aggregateApps: ` +
				`${unknown.join(", ")}. Valid aggregateApps slugs: ${[...aggregateSlugs].join(", ")}. ` +
				`Operators should align guidanceSkillApps with explicit aggregateApps slugs.`,
		);
	}
}
