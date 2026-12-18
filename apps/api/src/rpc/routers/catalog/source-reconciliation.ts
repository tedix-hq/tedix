import { listMcpInventoryApps } from "@tedix/db/queries/mcp-subscription-targets";
import {
	publishMcpListChangedEventsSoon,
	purgeMcpAggregateCache,
} from "../../../lib/mcp-subscriptions";
import { ensurePendingToolReviewApprovals } from "../../../services/tool-review-approvals";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import type { ReconcileCatalogAppStage } from "@tedix/api-contract/schemas/catalog-app-lifecycle";
import {
	CreateBaseAppFromCatalogError,
	createBaseAppFromCatalog,
} from "@tedix/db/queries/catalog/create-base-app";
import {
	getCatalogAppById,
	getCatalogAppBySlug,
} from "@tedix/db/queries/catalog/get-app";
import { previewOpenApiToolImport } from "../../../services/openapi-tool-import";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import { propagateTools } from "@tedix/db/queries/catalog/fork-propagation";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import { resolveDriftReport } from "@tedix/db/queries/catalog/drift-reports";
import { syncCatalogToolsToApp } from "@tedix/db/queries/catalog/sync-tools-to-app";
import {
	fleetCatalogOs,
	getCatalogBaseApp,
	pushReconcileStage,
} from "./policy-quality";
import { hasAggregateAppOverlay } from "./catalog-aggregate-apps";
import { queueOpenApiSyncWorkflow } from "./catalog-openapi-sync";
import { stageData, summarizeBaseApp } from "./catalog-installability";
import { CATALOG_APP_INVENTORY_METHODS } from "./install-scan";
import {
	propagationChangedAppIds,
	scanUpstreamCatalogAppNow,
} from "./upstream-catalog-scan";

export const reconcileCatalogAppProcedure = fleetCatalogOs.reconcileApp
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db } = context;
		const dryRun = input.dryRun ?? true;
		const catalogApp = input.catalogAppId
			? await getCatalogAppById(db, input.catalogAppId)
			: input.slug
				? await getCatalogAppBySlug(db, input.slug)
				: null;
		if (!catalogApp) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				input.catalogAppId
					? `Catalog app not found: ${input.catalogAppId}`
					: `Catalog app not found for slug: ${input.slug ?? "(missing)"}`,
			);
		}
		if (!catalogApp.slug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Catalog app ${catalogApp.id} must have a slug before reconciliation`,
			);
		}
		if (!catalogApp.toolSource) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Catalog app ${catalogApp.slug} must declare tool_source before reconciliation`,
			);
		}
		const stages: ReconcileCatalogAppStage[] = [];
		let baseApp = await getCatalogBaseApp(db, catalogApp.id, input.baseAppId);
		if (input.baseAppId && !baseApp) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Base/custom app not found: ${input.baseAppId}`,
			);
		}
		if (baseApp && hasAggregateAppOverlay(baseApp)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Refusing to reconcile proxy app "${baseApp.name}" (${baseApp.id}). Proxy apps keep zero app_tools rows and inherit through mcpConfig.aggregateApps; reconcile the platform base app or an explicit custom fork instead.`,
			);
		}
		pushReconcileStage(
			stages,
			"resolve",
			"completed",
			baseApp
				? `Resolved catalog app ${catalogApp.slug} and base app ${baseApp.slug}.`
				: `Resolved catalog app ${catalogApp.slug}; no linked base app found.`,
			stageData({
				catalogAppId: catalogApp.id,
				slug: catalogApp.slug,
				toolSource: catalogApp.toolSource,
				baseAppId: baseApp?.id,
				baseAppSlug: baseApp?.slug,
			}),
		);
		if (input.reviewOnly) {
			if (!baseApp || input.customForkAppIds.length > 0) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Review-only reconciliation requires an existing base app and no custom forks.",
				);
			}
			pushReconcileStage(
				stages,
				"catalog_to_app",
				dryRun ? "would_run" : "completed",
				"Refresh pending tool reviews from stored tools; no tool changes are approved or rejected.",
			);
		} else if (catalogApp.toolSource === "openapi") {
			if (!baseApp) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`OpenAPI catalog app ${catalogApp.slug} needs baseAppId or a linked base app`,
				);
			}
			if (dryRun) {
				const result = await previewOpenApiToolImport(db, {
					appId: baseApp.id,
					dryRun: true,
				});
				pushReconcileStage(
					stages,
					"openapi_import",
					"would_run",
					`Would import OpenAPI tools for ${baseApp.slug}: ${result.planned} planned, ${result.inSync} in sync, ${result.failed} failed.`,
					stageData({
						totalOperations: result.totalOperations,
						planned: result.planned,
						inSync: result.inSync,
						failed: result.failed,
					}),
				);
				pushReconcileStage(
					stages,
					"catalog_projection",
					"would_run",
					`Would project generated base-app tools from ${baseApp.slug} into the catalog snapshot after OpenAPI sync.`,
				);
			} else {
				const queued = await queueOpenApiSyncWorkflow(context, {
					appId: baseApp.id,
					dryRun: false,
				});
				pushReconcileStage(
					stages,
					"openapi_import",
					"completed",
					`Queued OpenApiSyncWorkflow for ${baseApp.slug}.`,
					stageData({
						workflowId: queued.workflowId,
					}),
				);
				pushReconcileStage(
					stages,
					"catalog_projection",
					"completed",
					`Catalog projection will run inside OpenApiSyncWorkflow after generated tools are refreshed.`,
					stageData({
						workflowId: queued.workflowId,
					}),
				);
			}
		} else if (catalogApp.toolSource === "tedix_app") {
			if (!baseApp) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Tedix-owned catalog app ${catalogApp.slug} needs baseAppId or a linked base app`,
				);
			}
			if (dryRun) {
				pushReconcileStage(
					stages,
					"catalog_projection",
					"would_run",
					`Would project enabled base-app tools from ${baseApp.slug} into the catalog snapshot.`,
				);
			} else {
				const projection = await projectCatalogToolsFromBaseApp(
					db,
					catalogApp.id,
				);
				pushReconcileStage(
					stages,
					"catalog_projection",
					"completed",
					projection.summary,
					stageData({
						activeTools: projection.activeTools,
						added: projection.added,
						updated: projection.updated,
						removed: projection.removed,
					}),
				);
			}
		} else {
			const mcpServerUrl =
				input.mcpServerUrl ??
				catalogApp.mcpEndpointNormalized ??
				catalogApp.baseUrl ??
				null;
			if (!mcpServerUrl) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Upstream MCP catalog app ${catalogApp.slug} needs mcpServerUrl or a stored MCP endpoint`,
				);
			}
			let firstPartyRelease;
			if (dryRun) {
				pushReconcileStage(
					stages,
					"upstream_scan",
					"would_run",
					`Would scan upstream MCP endpoint ${mcpServerUrl}.`,
				);
			} else {
				const drift = await scanUpstreamCatalogAppNow(
					context,
					catalogApp,
					mcpServerUrl,
				);
				firstPartyRelease = drift.firstPartyRelease;
				pushReconcileStage(
					stages,
					"upstream_scan",
					"completed",
					`Scanned upstream MCP endpoint: ${drift.addedTools} added, ${drift.changedTools} changed, ${drift.removedTools} removed, ${drift.resourceCount} resources, ${drift.resourceTemplateCount} resource templates, ${drift.promptCount} prompts.`,
					stageData({
						addedTools: drift.addedTools,
						changedTools: drift.changedTools,
						removedTools: drift.removedTools,
						resourceCount: drift.resourceCount,
						resourceTemplateCount: drift.resourceTemplateCount,
						promptCount: drift.promptCount,
						healthStatus: drift.healthStatus,
						signInRequiredToolsDiscovered: drift.signInRequiredToolsDiscovered,
					}),
				);
			}
			if (!baseApp && input.organizationId) {
				if (dryRun) {
					pushReconcileStage(
						stages,
						"catalog_to_app",
						"would_run",
						`Would create a linked base app for ${catalogApp.slug} in organization ${input.organizationId}.`,
					);
				} else {
					const created = await createBaseAppOrRefuse(db, {
						firstPartyRelease,
						catalogAppId: catalogApp.id,
						organizationId: input.organizationId,
						connectionProviderId: input.connectionProviderId,
						connectionScope: input.connectionScope,
						connectionScopes: input.connectionScopes,
						dryRun: false,
					});
					await purgeMcpAggregateCache(
						context.env,
						"catalog.reconcile_app base creation",
					);
					baseApp = {
						id: created.app.id,
						slug: created.app.slug,
						name: created.app.name,
						organizationId: created.app.organizationId,
						metadata: {},
					};
					pushReconcileStage(
						stages,
						"catalog_to_app",
						created.sync.errors.length > 0
							? "completed_with_rejections"
							: "completed",
						`Created linked base app ${baseApp.slug}. ${created.sync.summary}`,
						stageData({
							baseAppId: baseApp.id,
							baseAppSlug: baseApp.slug,
							toolResults: created.sync.results.length,
							rejectedTools: JSON.stringify(
								created.sync.results.filter(
									(result) =>
										result.reason &&
										created.sync.errors.includes(result.reason),
								),
							),
						}),
					);
				}
			} else if (baseApp) {
				const sync = await syncCatalogToolsToApp(db, {
					firstPartyRelease,
					catalogAppId: catalogApp.id,
					appId: baseApp.id,
					mcpServerUrl,
					connectionProviderId: input.connectionProviderId,
					connectionScope: input.connectionScope,
					connectionScopes: input.connectionScopes,
					dryRun,
					disableRemoved: true,
				});
				if (!dryRun) {
					await purgeMcpAggregateCache(
						context.env,
						"catalog.reconcile_app schema sync",
					);
					if (sync.errors.length === 0) {
						await resolveDriftReport(db, catalogApp.id);
					}
					publishMcpListChangedEventsSoon(
						context.waitUntil,
						context.env,
						{
							apps: await listMcpInventoryApps(db, [baseApp.id]),
						},
						CATALOG_APP_INVENTORY_METHODS,
					);
				}
				pushReconcileStage(
					stages,
					"catalog_to_app",
					dryRun
						? "would_run"
						: sync.errors.length > 0
							? "completed_with_rejections"
							: "completed",
					sync.summary,
					stageData({
						resultCount: sync.results.length,
						rejectedTools: JSON.stringify(
							sync.results.filter(
								(result) =>
									result.reason && sync.errors.includes(result.reason),
							),
						),
					}),
				);
			} else {
				pushReconcileStage(
					stages,
					"catalog_to_app",
					"skipped",
					"No linked base app found; pass organizationId to create one or baseAppId to reconcile an existing app.",
				);
			}
		}
		if (!dryRun && baseApp) {
			await ensurePendingToolReviewApprovals(db, {
				organizationId: baseApp.organizationId,
				appId: baseApp.id,
				appName: baseApp.name,
			});
		}
		if (input.customForkAppIds.length === 0) {
			pushReconcileStage(
				stages,
				"custom_fork_propagation",
				"skipped",
				"No custom fork app IDs supplied for propagation.",
			);
		} else if (!baseApp) {
			pushReconcileStage(
				stages,
				"custom_fork_propagation",
				"skipped",
				"Custom fork propagation needs a resolved base app.",
			);
		} else {
			const propagation = await propagateTools(db, {
				sourceAppId: baseApp.id,
				appIds: input.customForkAppIds,
				applyTypes: [
					"schema_changed",
					"description_changed",
					"metadata_changed",
					"new_tool",
					"removed_tool",
				],
				preserveFields: [
					"auth.scopes",
					"auth.scope",
					"auth.credentialScope",
					"auth.credentialPreference",
					"auth.connectionId",
					"baseUrl",
				],
				dryRun,
			});
			const propagationAppIds = propagationChangedAppIds(propagation);
			if (!dryRun && propagationAppIds.length > 0) {
				await purgeMcpAggregateCache(
					context.env,
					"catalog.reconcile_app fork propagation",
				);
				publishMcpListChangedEventsSoon(
					context.waitUntil,
					context.env,
					{
						apps: await listMcpInventoryApps(db, propagationAppIds),
					},
					CATALOG_APP_INVENTORY_METHODS,
				);
			}
			pushReconcileStage(
				stages,
				"custom_fork_propagation",
				dryRun ? "would_run" : "completed",
				propagation.summary,
				stageData({
					targetApps: input.customForkAppIds.length,
					resultCount: propagation.results.length,
				}),
			);
		}
		const completed = stages.filter(
			(stage) =>
				stage.status === "completed" ||
				stage.status === "completed_with_rejections",
		).length;
		const wouldRun = stages.filter(
			(stage) => stage.status === "would_run",
		).length;
		const skipped = stages.filter((stage) => stage.status === "skipped").length;
		return {
			catalogAppId: catalogApp.id,
			catalogAppName: catalogApp.name,
			catalogAppSlug: catalogApp.slug,
			toolSource: catalogApp.toolSource,
			dryRun,
			baseApp: summarizeBaseApp(baseApp),
			stages,
			summary: `${catalogApp.slug}: ${completed} completed, ${wouldRun} would run, ${skipped} skipped.`,
		};
	});

export const createBaseAppFromCatalogProcedure =
	fleetCatalogOs.createBaseAppFromCatalog
		.use(withAuthorization("apps:create", "catalog:manage"))
		.handler(async ({ input, context }) => {
			requireCatalogOperatorAccess(context);
			const { db } = context;
			const result = await createBaseAppOrRefuse(db, input);
			if (!input.dryRun) {
				await ensurePendingToolReviewApprovals(db, {
					organizationId: result.app.organizationId,
					appId: result.app.id,
					appName: result.app.name,
				});
			}
			return {
				app: {
					id: result.app.id,
					slug: result.app.slug,
					name: result.app.name,
					organizationId: result.app.organizationId,
				},
				created: result.created,
				adopted: result.adoptedOrphan,
				previousCatalogAppId: result.previousCatalogAppId,
				sync: result.sync,
			};
		});

async function createBaseAppOrRefuse(
	...args: Parameters<typeof createBaseAppFromCatalog>
) {
	try {
		return await createBaseAppFromCatalog(...args);
	} catch (error) {
		if (error instanceof CreateBaseAppFromCatalogError)
			throw createError(ErrorCodes[error.code], error.message);
		throw error;
	}
}
