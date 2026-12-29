/**
 * OpenApiSyncWorkflow
 *
 * Durable refresh path for external REST app_tools generated from OpenAPI
 * specs. Apps opt in through metadata.mcpConfig.openApiSync.
 */

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import type {
	OpenApiImportInput,
	OpenApiImportResult,
} from "@tedix/api-contract/schemas/catalog-openapi";

import type { DbClient } from "@tedix/db/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { withCoreStoreSteps } from "./core-store-step";
import { getAppById } from "@tedix/db/queries/app-records";
import {
	getAppMetadataById,
	getLinkedOpenApiCatalogSnapshot,
	listApiSyncApps,
} from "@tedix/db/queries/apps";
import { projectCatalogToolsFromBaseApp } from "@tedix/db/queries/catalog/catalog-surface-sync";
import { reportUnclassifiedWriteCapability } from "@tedix/db/queries/catalog/write-capability";
import { publishMcpListChangedEvents } from "../lib/mcp-cache-invalidation";
import {
	type GoogleDiscoveryImportResult,
	runGoogleDiscoveryToolImport,
} from "../services/google-discovery-tool-import";
import { executeOpenApiToolImport } from "../services/openapi-tool-import";
import { ensurePendingToolReviewApprovals } from "../services/tool-review-approvals";

export type OpenApiSyncWorkflowInput = Partial<OpenApiImportInput> & {
	appIds?: string[];
	limit?: number;
	source?: "openapi" | "google-discovery";
	reviewExistingTools?: boolean;
};

async function requestToolReview(db: DbClient, appId: string) {
	const app = await getAppById(db, appId);
	if (!app) throw new Error(`Imported app ${appId} no longer exists`);
	await ensurePendingToolReviewApprovals(db, {
		organizationId: app.organizationId,
		appId,
		appName: app.name,
	});
}

/** Google names an operation by its method id. */
function googleImportResult(
	result: GoogleDiscoveryImportResult,
): OpenApiImportResult {
	return {
		...result,
		items: result.items.map(({ methodId, service: _service, ...item }) => ({
			...item,
			operationId: methodId,
		})),
	};
}

async function projectLinkedOpenApiCatalogSnapshot(
	db: DbClient,
	appId: string,
) {
	const linked = await getLinkedOpenApiCatalogSnapshot(db, appId);

	if (!linked?.catalogAppId || linked.toolSource !== "openapi") return null;
	return projectCatalogToolsFromBaseApp(db, linked.catalogAppId);
}

function parseMetadata(raw: unknown): { mcpConfig?: Record<string, unknown> } {
	return raw && typeof raw === "object" && !Array.isArray(raw)
		? (raw as { mcpConfig?: Record<string, unknown> })
		: {};
}

export class OpenApiSyncWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	OpenApiSyncWorkflowInput
> {
	async run(
		event: WorkflowEvent<OpenApiSyncWorkflowInput>,
		step: WorkflowStep,
	) {
		step = withCoreStoreSteps(this.env, step);
		const db = coreDb(this.env);
		const payload = event.payload ?? {};
		const appIds = await step.do("plan openapi app sync", async () => {
			const appIds = payload.appIds
				? payload.appIds
				: payload.appId
					? [payload.appId]
					: (
							await listApiSyncApps(db, {
								source: payload.source,
								limit: payload.limit,
							})
						).map((app) => app.id);

			return [...new Set(appIds)];
		});
		const results: OpenApiImportResult[] = [];
		const projections = [];
		for (const [index, appId] of appIds.entries()) {
			let result: OpenApiImportResult | undefined;
			try {
				if (
					payload.reviewExistingTools &&
					payload.appId === appId &&
					!payload.dryRun
				) {
					await step.do(`review already imported tools ${index}`, () =>
						requestToolReview(db, appId),
					);
				}
				result = await step.do(`import openapi app ${index}`, async () => {
					const appMetadata = await getAppMetadataById(db, appId);
					const mcpConfig = parseMetadata(appMetadata).mcpConfig;
					const useGoogleDiscovery =
						payload.source === "google-discovery" ||
						(payload.source !== "openapi" &&
							mcpConfig?.googleDiscoverySync &&
							typeof mcpConfig.googleDiscoverySync === "object" &&
							(mcpConfig.googleDiscoverySync as { enabled?: unknown })
								.enabled === true);
					return useGoogleDiscovery
						? googleImportResult(
								await runGoogleDiscoveryToolImport(db, {
									appId,
									dryRun: payload.dryRun ?? false,
									limit: payload.limit,
								}),
							)
						: await executeOpenApiToolImport(
								db,
								payload.appId === appId
									? ({
											...payload,
											appId,
											dryRun: payload.dryRun ?? false,
										} as OpenApiImportInput)
									: {
											appId,
											dryRun: payload.dryRun ?? false,
										},
							);
				});
				if (!result.dryRun) {
					if (result.created + result.updated > 0) {
						await step.do(`request openapi tool review ${index}`, () =>
							requestToolReview(db, appId),
						);
					}
					const projection = await step.do(`project openapi app ${index}`, () =>
						projectLinkedOpenApiCatalogSnapshot(db, appId),
					);
					if (projection) projections.push(projection);

					// Applied app_tools rewrites change tools/list and the derived
					// ui:// widget resources for live MCP subscribers.
					if (result.deleted > 0) {
						await step.do(`notify openapi app ${index}`, async () => {
							const app = await getAppById(db, appId);
							if (!app)
								throw new Error(`Imported app ${appId} no longer exists`);
							await publishMcpListChangedEvents(
								this.env,
								{
									apps: [app],
								},
								[
									"notifications/tools/list_changed",
									"notifications/resources/list_changed",
								],
							);
						});
					}
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				result = await step.do(
					`record failed openapi app ${index}`,
					async () =>
						({
							appId,
							dryRun: payload.dryRun ?? false,
							totalOperations: 0,
							planned: 0,
							created: 0,
							updated: 0,
							deleted: 0,
							inSync: 0,
							skipped: 0,
							...result,
							failed: (result?.failed ?? 0) + 1,
							items: [
								...(result?.items ?? []),
								{
									toolId: "*",
									operationId: null,
									method: "*",
									path: "*",
									status: "failed",
									message,
								},
							],
						}) satisfies OpenApiImportResult,
				);
			}
			results.push(result);
		}
		const failedApps = results.filter((result) => result.failed > 0).length;
		// The sync writes a declared writeCapability on every new row; rows that
		// predate the declaration requirement can still carry NULL (gated). List
		// that residual backlog per app so the operator sees what re-syncing did
		// not classify.
		const writeCapabilityReport = await step.do(
			"report unclassified write capability",
			async () => {
				const reports = [];
				for (const appId of appIds) {
					reports.push(
						await reportUnclassifiedWriteCapability(db, {
							appId,
							limit: 100,
						}),
					);
				}
				return reports;
			},
		);
		return {
			writeCapabilityReport,
			status:
				failedApps === 0
					? "succeeded"
					: failedApps === results.length
						? "failed"
						: "partial",
			failedApps,
			apps: results.length,
			created: results.reduce((sum, result) => sum + result.created, 0),
			updated: results.reduce((sum, result) => sum + result.updated, 0),
			deleted: results.reduce((sum, result) => sum + result.deleted, 0),
			inSync: results.reduce((sum, result) => sum + result.inSync, 0),
			failed: results.reduce((sum, result) => sum + result.failed, 0),
			projections: projections.map((projection) => ({
				catalogAppId: projection.catalogAppId,
				sourceAppId: projection.sourceAppId,
				activeTools: projection.activeTools,
				added: projection.added,
				updated: projection.updated,
				removed: projection.removed,
			})),
			results,
		};
	}
}
