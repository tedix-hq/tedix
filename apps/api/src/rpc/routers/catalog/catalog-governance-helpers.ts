import { withAuthorization } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import {
	createAppWithId,
	deleteApp,
	updateApp,
} from "@tedix/db/queries/app-records";
import {
	deleteUnusedCatalogApp,
	updateCatalogApp,
} from "@tedix/db/queries/catalog/get-app";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import {
	previewOpenApiToolImport,
	executeOpenApiToolImport,
	prepareOpenApiImportSource,
} from "../../../services/openapi-tool-import";
import { OpenApiImportInputError } from "../../../services/openapi-tool-import-helpers";
import { syncCatalogAppFromStore } from "@tedix/db/queries/catalog/upsert-sync";
import { toJsonRecord } from "@tedix/db/utils/json";
import { upsertConnectionProviderWithId } from "@tedix/auth/connection-providers";
import { forgetShownProviderApps } from "../connections/saved-provider-apps";
import { purgeMcpAggregateCache } from "../../../lib/mcp-cache-invalidation";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { TenantMcpInstallResult, fleetCatalogOs } from "./policy-quality";
import { queueOpenApiSyncWorkflow } from "./catalog-openapi-sync";
import { readNamespaceToolScopes } from "./catalog-aggregate-apps";
import { installTenantMcpAppFromCatalog } from "./catalog-install";
import { mcpConfigRecord, metadataRecord } from "./catalog-installability";
import {
	findReusableTenantOpenApiBaseApp,
	findReusableTenantOpenApiCatalogApp,
	normalizeTenantOpenApiManifest,
	resolveTenantOpenApiAuth,
} from "./tenant-openapi-governance";
import {
	openApiSyncMetadataFromInput,
	resolveTenantMcpTargetAggregator,
	tenantOpenApiImportInput,
} from "./tenant-openapi-install";

export const createTenantOpenApiMcpAppProcedure =
	fleetCatalogOs.createTenantOpenApiMcpApp
		.use(withAuthorization(["apps:create", "apps:update"], "apps:write"))
		.handler(async ({ input, context }) => {
			const { db } = context;
			const { dryRun, appSlug, catalogSlug, namespace } =
				normalizeTenantOpenApiManifest(input);
			const { orgId, targetAggregator } =
				await resolveTenantMcpTargetAggregator(
					context,
					input.targetAggregatorSlug,
				);
			const organization = await getOrganizationById(db, orgId);
			const tenantSuffix =
				organization?.slug ?? targetAggregator.slug.replace(/-unified$/, "");
			const proxySlug = (
				input.proxySlug ?? `${appSlug}-${tenantSuffix}`
			).toLowerCase();
			const plannedCatalogId = crypto.randomUUID();
			const plannedBaseAppId = crypto.randomUUID();
			const plannedProxyAppId = crypto.randomUUID();
			const {
				connectionProviderPlan,
				providerCredentialProfile,
				effectiveConnectionProviderId,
				openApiInputOverrides,
			} = resolveTenantOpenApiAuth(context, input, appSlug, tenantSuffix);
			let connectionProviderStatus: "planned" | "created" | "updated" | null =
				connectionProviderPlan && dryRun ? "planned" : null;
			const existingCatalog = await findReusableTenantOpenApiCatalogApp(
				context,
				orgId,
				catalogSlug,
			);
			let catalogApp = existingCatalog;
			let catalogCreated = false;
			let catalogSyncStarted = false;
			let baseCreated = false;
			let proxyInstallStarted = false;
			try {
				const plannedImportInput = tenantOpenApiImportInput(
					input,
					plannedBaseAppId,
					namespace,
					openApiInputOverrides,
				);
				const source = dryRun
					? undefined
					: await prepareOpenApiImportSource(plannedImportInput);
				if (!catalogApp && !dryRun) {
					catalogSyncStarted = true;
					const syncResult = await syncCatalogAppFromStore(
						db,
						{
							source: "tedi",
							sourceAppId: `tenant-openapi:${orgId}:${appSlug}`,
							name: input.name,
							description: input.description ?? null,
							modelDescription: input.description ?? null,
							baseUrl: null,
							connectorType: "MCP",
							distributionChannel: "INDIVIDUAL",
							developerType: "TRUSTED_PARTNER",
							status: "ENABLED",
							category: input.category ?? null,
							developer: input.developer ?? organization?.name ?? null,
							website: input.website ?? null,
							logoUrl: input.logoUrl ?? null,
							isDiscoverable: input.catalogDiscoverable ?? false,
							reviewStatus: "RELEASED",
							hasWrites: true,
							hasSync: true,
							authTypes: effectiveConnectionProviderId ? ["API_KEY"] : ["NONE"],
							rawData: toJsonRecord({
								tenantOpenApi: {
									organizationId: orgId,
									appSlug,
									targetAggregatorSlug: targetAggregator.slug,
									connectionProviderId: effectiveConnectionProviderId,
									createdBy: context.user?.sub ?? context.authType,
								},
							}),
						},
						{
							assetBaseUrl: context.env.ASSETS_URL,
							tenantOpenApiCatalogId: plannedCatalogId,
						},
					);
					if (!syncResult) {
						throw createError(
							ErrorCodes.INTERNAL_SERVER_ERROR,
							"Failed to create tenant OpenAPI catalog app",
						);
					}
					catalogApp = syncResult.app;
					catalogCreated = syncResult.created;
				}
				if (catalogApp && !dryRun) {
					const updated = await updateCatalogApp(db, catalogApp.id, {
						slug: catalogSlug,
						name: input.name,
						description: input.description ?? catalogApp.description,
						modelDescription: input.description ?? catalogApp.modelDescription,
						category: input.category ?? catalogApp.category,
						developer: input.developer ?? catalogApp.developer,
						website: input.website ?? catalogApp.website,
						logoUrl: input.logoUrl ?? catalogApp.logoUrl,
						isDiscoverable: input.catalogDiscoverable ?? false,
						toolSource: "openapi",
					});
					if (!updated) {
						throw createError(
							ErrorCodes.INTERNAL_SERVER_ERROR,
							"Failed to update tenant OpenAPI catalog app",
						);
					}
					catalogApp = updated;
				}
				const existingSlugOwner = await findReusableTenantOpenApiBaseApp(
					db,
					orgId,
					appSlug,
					catalogApp?.id,
				);
				if (connectionProviderPlan && !dryRun) {
					connectionProviderStatus = (
						await upsertConnectionProviderWithId(
							connectionProviderPlan.id,
							connectionProviderPlan.config,
							context.env,
						)
					).status;
					await forgetShownProviderApps(context.env);
				}
				const effectiveConnectionProvider = input.connectionProviderId
					? {
							id: input.connectionProviderId,
							name: input.connectionProviderId,
							type: "api_key" as const,
							status: "existing" as const,
						}
					: connectionProviderPlan
						? {
								id: connectionProviderPlan.id,
								name: connectionProviderPlan.name,
								type: connectionProviderPlan.type,
								status: connectionProviderStatus ?? ("planned" as const),
							}
						: null;
				let baseApp = existingSlugOwner ?? null;
				const importInput = {
					...plannedImportInput,
					appId: baseApp?.id ?? plannedBaseAppId,
				};
				const baseMetadata = openApiSyncMetadataFromInput(
					importInput,
					baseApp?.metadata,
					providerCredentialProfile,
				);
				if (!baseApp && !dryRun) {
					const now = new Date().toISOString();
					baseCreated = true;
					baseApp =
						(await createAppWithId(db, {
							id: plannedBaseAppId,
							organizationId: orgId,
							name: input.name,
							slug: appSlug,
							description: input.description ?? null,
							logoUrl: input.logoUrl ?? null,
							visibility: input.visibility,
							discoveryStatus: "pending",
							metadata: baseMetadata,
							catalogAppId: catalogApp?.id ?? null,
							sourceAppId: null,
							createdAt: now,
							updatedAt: now,
						})) ?? null;
				} else if (baseApp && !dryRun) {
					baseApp =
						(await updateApp(db, baseApp.id, {
							name: input.name,
							description: input.description ?? baseApp.description,
							logoUrl: input.logoUrl ?? baseApp.logoUrl,
							visibility: input.visibility,
							metadata: baseMetadata,
							catalogAppId: catalogApp?.id ?? baseApp.catalogAppId,
							updatedAt: new Date().toISOString(),
						})) ?? baseApp;
				}
				const effectiveCatalogApp = catalogApp ?? {
					id: plannedCatalogId,
					slug: catalogSlug,
					name: input.name,
					toolSource: "openapi",
					isDiscoverable: input.catalogDiscoverable ?? false,
				};
				const effectiveBaseApp = baseApp ?? {
					id: plannedBaseAppId,
					organizationId: orgId,
					name: input.name,
					slug: appSlug,
					catalogAppId: effectiveCatalogApp.id,
				};
				let openApiPreview = null;
				if (dryRun && baseApp) {
					openApiPreview = await previewOpenApiToolImport(db, {
						...importInput,
						dryRun: true,
					});
				}

				// Write the generated definitions before installing the proxy.
				// The catalog projection includes only tools that are already live.
				if (!dryRun) {
					const initialImport = await executeOpenApiToolImport(
						db,
						importInput,
						source,
					);
					if (initialImport.failed > 0) {
						throw createError(
							ErrorCodes.BAD_REQUEST,
							`OpenAPI import failed for tenant app "${appSlug}"`,
						);
					}
					await projectCatalogToolsFromBaseApp(db, effectiveCatalogApp.id);
				}
				proxyInstallStarted = !dryRun;
				const proxyInstall = dryRun
					? ({
							dryRun: true,
							created: true,
							attached: true,
							proxyApp: {
								id: null,
								organizationId: orgId,
								name: input.name,
								slug: proxySlug,
								visibility: input.visibility,
								sourceAppId: effectiveBaseApp.id,
								catalogAppId: effectiveCatalogApp.id,
							},
							targetAggregator: {
								id: targetAggregator.id,
								slug: targetAggregator.slug,
								organizationId: targetAggregator.organizationId,
							},
							baseApp: {
								id: effectiveBaseApp.id,
								slug: effectiveBaseApp.slug,
								name: effectiveBaseApp.name,
							},
							catalogApp: {
								id: effectiveCatalogApp.id,
								slug: effectiveCatalogApp.slug ?? effectiveCatalogApp.id,
								name: effectiveCatalogApp.name,
							},
							aggregateEntry: {
								slug: proxySlug,
								prefix: namespace,
								...(effectiveConnectionProviderId
									? {
											connectionProviderId: effectiveConnectionProviderId,
											connectionScope: input.connectionScope ?? "tenant",
										}
									: {}),
								...(openApiInputOverrides.authScopes?.length
									? {
											connectionScopes: openApiInputOverrides.authScopes,
										}
									: {}),
							},
							toolScopes: input.toolScopes,
							summary: `Dry run: would create proxy "${proxySlug}" and attach it to "${targetAggregator.slug}".`,
						} satisfies TenantMcpInstallResult)
					: await installTenantMcpAppFromCatalog(
							context,
							{
								catalogAppId: effectiveCatalogApp.id,
								targetAggregatorSlug: targetAggregator.slug,
								slug: proxySlug,
								name: input.name,
								description: input.description,
								visibility: input.visibility,
								prefix: namespace,
								connectionProviderId: effectiveConnectionProviderId,
								connectionScope: effectiveConnectionProviderId
									? (input.connectionScope ?? "tenant")
									: undefined,
								connectionScopes: openApiInputOverrides.authScopes,
								toolScopes: input.toolScopes,
								dryRun: false,
							},
							{
								baseAppId: effectiveBaseApp.id,
								newProxyAppId: plannedProxyAppId,
							},
						);
				const openApiSync = dryRun
					? {
							appId: baseApp?.id ?? null,
							workflowId: null,
							status: "skipped" as const,
							message: baseApp
								? "Dry run: previewed OpenAPI import against existing base app."
								: "Dry run: base app does not exist yet, so OpenAPI import preview was skipped.",
						}
					: await queueOpenApiSyncWorkflow(context, {
							...importInput,
							reviewExistingTools: true,
						});
				if (!dryRun) {
					const actor = auditActor(context);
					await emitAuditEvent(db, {
						organizationId: orgId,
						actorId: actor.actorId,
						actorType: actor.actorType,
						action: "catalog.tenant_openapi_mcp_app.created",
						resourceType: "app",
						resourceId: effectiveBaseApp.id,
						metadata: {
							...actor.actorMetadata,
							catalogAppId: effectiveCatalogApp.id,
							catalogAppSlug: effectiveCatalogApp.slug,
							baseAppSlug: effectiveBaseApp.slug,
							proxyAppSlug: proxyInstall.proxyApp.slug,
							targetAggregatorSlug: targetAggregator.slug,
							connectionProviderId: effectiveConnectionProvider?.id,
							connectionProviderStatus: effectiveConnectionProvider?.status,
							openApiWorkflowId: openApiSync.workflowId,
						},
						ipAddress: context.headers.get("CF-Connecting-IP"),
						userAgent: context.headers.get("User-Agent"),
					});
				}
				return {
					dryRun,
					created: {
						catalogApp: catalogCreated || (!existingCatalog && dryRun),
						baseApp: baseCreated || (!existingSlugOwner && dryRun),
						proxyApp: proxyInstall.created,
						connectionProvider:
							effectiveConnectionProvider?.status === "created" ||
							effectiveConnectionProvider?.status === "planned",
					},
					connectionProvider: effectiveConnectionProvider,
					catalogApp: {
						id: effectiveCatalogApp.id,
						slug: effectiveCatalogApp.slug ?? catalogSlug,
						name: effectiveCatalogApp.name,
						source: "tedi" as const,
						toolSource: "openapi" as const,
						isDiscoverable: input.catalogDiscoverable ?? false,
					},
					baseApp: {
						id: effectiveBaseApp.id,
						organizationId: orgId,
						name: effectiveBaseApp.name,
						slug: effectiveBaseApp.slug,
						catalogAppId: effectiveCatalogApp.id,
					},
					proxyInstall,
					openApiPreview,
					openApiSync,
					summary: dryRun
						? `Dry run: would create or refresh tenant OpenAPI app "${appSlug}", catalog row "${catalogSlug}", proxy "${proxySlug}", and attach it to "${targetAggregator.slug}".`
						: `Created or refreshed tenant OpenAPI app "${appSlug}", queued OpenAPI sync, and attached proxy "${proxySlug}" to "${targetAggregator.slug}".`,
				};
			} catch (error) {
				if (!dryRun) {
					// These IDs were reserved for this request. Reused apps and
					// catalog rows can have working tools and must survive.
					const cleanup = async (
						id: string,
						remove: () => Promise<unknown>,
					) => {
						try {
							await remove();
						} catch (cleanupError) {
							console.error("OpenAPI app creation rollback failed", {
								id,
								exception: safeExceptionTopology(cleanupError),
							});
						}
					};
					if (proxyInstallStarted) {
						const previousScopes = readNamespaceToolScopes(
							mcpConfigRecord(metadataRecord(targetAggregator.metadata)),
						);
						await cleanup(plannedProxyAppId, () =>
							deleteApp(db, plannedProxyAppId, {
								aggregatorId: targetAggregator.id,
								namespace,
								installedScopes: [...new Set(input.toolScopes)],
								previousScopes: previousScopes[namespace],
							}),
						);
						await purgeMcpAggregateCache(
							context.env,
							"tenant-openapi-create-rollback",
						);
					}
					if (baseCreated) {
						await cleanup(plannedBaseAppId, () =>
							deleteApp(db, plannedBaseAppId),
						);
					}
					if (catalogSyncStarted) {
						await cleanup(plannedCatalogId, () =>
							deleteUnusedCatalogApp(db, plannedCatalogId),
						);
					}
				}
				if (error instanceof OpenApiImportInputError) {
					throw createError(ErrorCodes.BAD_REQUEST, error.message, error);
				}
				throw error;
			}
		});
