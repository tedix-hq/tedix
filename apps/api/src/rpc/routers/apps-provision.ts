import { implement } from "@orpc/server";
import { appsContract } from "@tedix/api-contract/contracts/apps";
import type { AppMetadata as ContractAppMetadata } from "@tedix/api-contract/schemas/app";
import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import {
	buildTedixMcpResourceUri,
	reconcileTedixMcpOwnershipTags,
} from "@tedix/auth/aih-audiences";
import { registerDescopeMcpResource } from "@tedix/auth/aih-mcp-server";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { createApp, getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getAppBySlug } from "@tedix/db/queries/apps";
import type { AppMetadata } from "@tedix/db/schema/apps";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { withAuth } from "../orpc-forwarded-identity";
import { toAppDto } from "./app-dto";
import {
	linkAggregateAppEntries,
	linkMetadataAggregateApps,
} from "./apps-aggregate-links";
import { assertTenantMcpConfigAllowed } from "./apps-mcp-config-policy";

const authedAppsOs = implement(appsContract)
	.$context<BaseContext>()
	.use(withAuth);

/**
 * Pattern presets — soft hints for `provisionAppProcedure`. Caller-supplied
 * `mcpConfig` overrides win, so these are starting points, not contracts.
 */
const MCP_SCOPE_DESCRIPTIONS = {
	...MCP_GRANULAR_CAPABILITY_SCOPES,
} as Record<string, string>;

const PROVISION_PATTERN_DEFAULTS = {
	materialized: {
		authMode: "authenticated" as const,
		// Catalog/provider apps are materialized into app_tools rows. This pattern
		// creates the authenticated shell; catalog sync owns the tool rows.
		codeMode: false,
	},
	customer: {
		authMode: "authenticated" as const,
		codeMode: false,
		toolScopes: {} as Record<string, string[]>,
	},
	aggregator: {
		authMode: "authenticated" as const,
		codeMode: true,
		// Granular namespace defaults are a starting point; previewToolScopes
		// should replace them with exact per-tool mappings.
		toolScopes: {
			admin: ["platform:admin"],
			tedis: ["mcp:tedis.write"],
			apps: ["mcp:apps.write"],
			memory: ["mcp:memory.write"],
			skills: ["mcp:skills.write"],
			content: ["mcp:content.write"],
			catalog: ["mcp:catalog.write"],
			observe: ["mcp:observe.write"],
			messaging: ["mcp:messaging.write"],
		} as Record<string, string[]>,
		scopeDescriptions: MCP_SCOPE_DESCRIPTIONS,
	},
};

/**
 * Provision an app — D1 row plus optional Descope OAuth Resource registration.
 *
 * Patterns are soft hints; user-supplied `mcpConfig` overrides win. AIH
 * registration is intentionally opt-in so internal platform base apps do not
 * create externally connectable OAuth resources by default. For apps that need
 * their own Tedix-hosted OAuth-protected MCP endpoint, this remains the
 * one-shot replacement for the manual sequence:
 *   1. tedix__create_app
 *   2. POST /v1/mgmt/resource/create  (Descope console)
 *   3. tedix__update_app to backfill descopeResourceId
 */
export const provisionAppProcedure = authedAppsOs.provision
	.use(AUTHZ.appsCreate)
	.handler(async ({ input, context }) => {
		const { db, env } = context;
		const orgId = input.organizationId ?? requireOrgId(context);

		// Cross-org provisioning is gated on platform-principal status.
		// Same-org callers always pass; cross-org callers need either the
		// `platform-admin` user role or the `platform:admin` API key scope.
		if (
			input.organizationId &&
			input.organizationId !== context.organizationId &&
			!isPlatformPrincipal(context)
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Organization access denied (cross-org provisioning requires platform-admin authority)",
			);
		}

		const slug = input.slug.toLowerCase();
		const existing = await getAppBySlug(db, slug);
		if (existing) {
			throw createError(
				ErrorCodes.CONFLICT,
				`App with slug "${slug}" already exists`,
			);
		}

		// Apps link by id: stamp every aggregate entry with its target's appId.
		const inputAggregateApps = await linkAggregateAppEntries(
			db,
			input.aggregateApps,
		);
		const { mcpConfig: inputMcpConfig } = await linkMetadataAggregateApps(db, {
			mcpConfig: input.mcpConfig,
		});

		await assertTenantMcpConfigAllowed(db, context, orgId, {
			mcpConfig: inputMcpConfig as Record<string, unknown> | undefined,
			aggregateApps: inputAggregateApps,
		});

		const pattern = input.pattern ?? "customer";
		const presets = PROVISION_PATTERN_DEFAULTS[pattern];
		const mcpServerUrl = `https://${slug}.mcp.${platformDomain(env)}/mcp`;

		// Hostname follows our standard MCP routing — see docs/engineering/mcp/runtime.md.
		// Custom domains can be set later via update_app.
		// Register Descope AIH MCP server only when explicitly requested, then
		// stamp its id into the D1 row's mcpConfig for first-read consistency.
		let descopeResourceId: string | null = null;
		if (input.registerDescopeAih === true) {
			try {
				const server = await registerDescopeMcpResource(
					{
						DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
						DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
					},
					{
						name: input.name,
						description: input.description ?? undefined,
						audienceWhitelist: [buildTedixMcpResourceUri(slug)],
						tags: reconcileTedixMcpOwnershipTags([], { app: slug }),
						// For the aggregator pattern, advertise capability scopes
						// so Descope policies and consent screens see them.
						approvedScopes:
							pattern === "aggregator"
								? {
										connectionsScopes: Object.entries(
											MCP_SCOPE_DESCRIPTIONS,
										).map(([name, description]) => ({
											name,
											description,
											optional: true,
										})),
									}
								: undefined,
					},
				);
				descopeResourceId = server.id;
			} catch (error) {
				console.warn(
					"[Apps] Failed to register Descope AIH MCP server (non-blocking, can backfill via update)",
					{ exception: safeExceptionTopology(error) },
				);
			}
		}

		// Compose final mcpConfig: pattern defaults < user overrides < computed
		// fields (descopeResourceId, expectedAudience, aggregateApps). Schema
		// defaults (authMode, capabilities, enforcePolicies) get filled in by
		// normalizeAppMetadata downstream.
		const mergedMcpConfig = {
			serverName: input.name,
			...presets,
			...inputMcpConfig,
			expectedAudience: mcpServerUrl,
			...(descopeResourceId ? { descopeResourceId } : {}),
			...(inputAggregateApps && inputAggregateApps.length > 0
				? { aggregateApps: inputAggregateApps }
				: inputMcpConfig?.aggregateApps
					? { aggregateApps: inputMcpConfig.aggregateApps }
					: {}),
		} as ContractAppMetadata["mcpConfig"];

		// Single-source tenant proxies inherit the aggregated base app's logo
		// (which itself came from the catalog), so the proxy AND any Descope
		// connection derived from it are branded instead of blank. Multi-app
		// aggregators keep their own brand logo (set via update_app), so we only
		// auto-inherit for the unambiguous single-aggregate proxy pattern.
		const soleAggregate =
			(inputAggregateApps?.length === 1 ? inputAggregateApps[0] : undefined) ??
			(inputMcpConfig?.aggregateApps?.length === 1
				? inputMcpConfig.aggregateApps[0]
				: undefined);
		const inheritedLogoUrl = soleAggregate?.slug
			? ((await getAppBySlug(db, soleAggregate.slug.toLowerCase()))?.logoUrl ??
				null)
			: null;

		const app = await createApp(db, {
			organizationId: orgId,
			name: input.name,
			slug,
			primaryDomain: null,
			description: input.description ?? null,
			logoUrl: inheritedLogoUrl,
			visibility: "private",
			discoveryStatus: "pending",
			metadata: {
				mcpConfig: mergedMcpConfig as unknown as AppMetadata["mcpConfig"],
			},
		});

		if (!app) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to create app",
			);
		}

		// Audit cross-org provisioning — platform-admin operation, recorded
		// against the TARGET org (where the app landed), not the caller.
		if (orgId !== context.organizationId) {
			const { emitAuditEvent, auditActor } = await import("../audit-helpers");
			const actor = auditActor(context);
			await emitAuditEvent(db, {
				organizationId: orgId,
				actorId: actor.actorId,
				actorType: actor.actorType,
				action: "app.provisioned_cross_org",
				resourceType: "app",
				resourceId: app.id,
				metadata: {
					...actor.actorMetadata,
					slug,
					pattern,
					descopeResourceId,
					callerOrgId: context.organizationId,
				},
				ipAddress: context.headers.get("CF-Connecting-IP"),
				userAgent: context.headers.get("User-Agent"),
			});
		}

		const appMetadata = getAppMetadataJson(app);
		return {
			app: toAppDto(app, { metadata: appMetadata ?? null }),
			descopeResourceId,
		};
	});
