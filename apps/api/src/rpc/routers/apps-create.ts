import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import {
	createApp,
	getAppByDomain,
	getAppMetadataJson,
} from "@tedix/db/queries/app-records";
import { getAppBySlug } from "@tedix/db/queries/apps";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import { generateAppSlug, isReservedAppSlug } from "../../utils/app";
import { getDomain } from "../../utils/url-processing";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { toAppDto } from "./app-dto";
import { normalizeAppMetadata } from "./app-metadata";
import { assertTenantMcpConfigAllowed } from "./apps-mcp-config-policy";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

/**
 * Contract-based create procedure implementation
 * Uses appsContract.create schema enforcement (CreateAppInputSchema)
 */
export const createAppProcedure = authedAppsOs.create
	.use(AUTHZ.appsCreate)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const orgId = requireOrgId(context);
		const {
			name,
			slug,
			description,
			primaryDomain,
			logoUrl,
			visibility,
			metadata,
		} = input;

		const mcpConfig = metadata && normalizeAppMetadata(metadata).mcpConfig;
		if (mcpConfig?.poppyConnection) {
			await assertTenantMcpConfigAllowed(db, context, orgId, { mcpConfig });
		}

		// Use provided domain or generate a placeholder
		const cleanDomain = primaryDomain ? getDomain(primaryDomain) : null;

		console.log(
			`[Create] Manually creating app: ${name}${cleanDomain ? ` (${cleanDomain})` : ""}`,
		);

		// Auto-generate slug with org prefix to prevent MCP subdomain collisions
		const org = await getOrganizationById(db, orgId);
		const appSlug = slug || generateAppSlug(name, org?.slug ?? undefined);
		// Tenant apps may not claim a platform-routing slug (home/kernel/tedix-unified)
		// — it would shadow the kernel/home aggregate surface. Platform provisioning
		// (provisionAppProcedure) is the only path allowed to create these.
		if (isReservedAppSlug(appSlug)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Slug "${appSlug}" is reserved for platform routing`,
			);
		}
		const existingBySlug = await getAppBySlug(db, appSlug);
		if (existingBySlug) {
			throw createError(
				ErrorCodes.CONFLICT,
				`App with slug "${appSlug}" already exists`,
			);
		}

		// Check if domain is already used (if provided)
		if (cleanDomain) {
			const existingByDomain = await getAppByDomain(db, cleanDomain);
			if (existingByDomain) {
				throw createError(
					ErrorCodes.CONFLICT,
					`App with domain "${cleanDomain}" already exists`,
				);
			}
		}

		// Create new app
		const app = await createApp(db, {
			organizationId: orgId,
			name,
			slug: appSlug,
			primaryDomain: cleanDomain,
			description: description || null,
			logoUrl:
				logoUrl ||
				(cleanDomain ? `https://logo.clearbit.com/${cleanDomain}` : null),
			visibility: visibility || "private",
			discoveryStatus: cleanDomain ? "discovered" : "pending",
			metadata: metadata
				? normalizeAppMetadata(metadata)
				: {
						manuallyCreated: true,
						createdAt: new Date().toISOString(),
					},
		});

		if (!app) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to create app",
			);
		}

		console.log(`[Create] Created app: ${app.name} (${app.id})`);

		const appMetadata = getAppMetadataJson(app);

		invalidateKernelContextCache(context, app.organizationId, "app.created");
		return toAppDto(app, { metadata: appMetadata ?? null });
	});
