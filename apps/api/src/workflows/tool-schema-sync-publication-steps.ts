import type { WorkflowStep } from "cloudflare:workers";
import { coreDb } from "@tedix/db/core-store/scope";
import { listMcpInventoryApps } from "@tedix/db/queries/mcp-subscription-targets";

export function publishMigratedToolMetadataStep(
	step: WorkflowStep,
	env: CloudflareEnv,
	expectedMigration: { id: number; name: string },
) {
	return step.do(
		"publish migrated tool metadata",
		{ retries: { limit: 1, delay: "2 seconds" }, timeout: "15 seconds" },
		async () => {
			const { reconcileToolMetadataPublication } =
				await import("../services/tool-metadata-publication");
			const result = await reconcileToolMetadataPublication(coreDb(env), env, {
				changed: false,
				reconcileRelease: true,
				expectedMigration,
			});
			return { publicationProtocol: 1, schemaWrites: 0, ...result };
		},
	);
}

export function pruneRetiredToolProjectionsStep(
	step: WorkflowStep,
	env: CloudflareEnv,
	appId: string,
	supersedingRelease: () => Promise<string | undefined>,
) {
	return step.do(
		"prune retired tool projections",
		{ retries: { limit: 3, delay: "5 seconds" }, timeout: "30 seconds" },
		async () => {
			if (await supersedingRelease()) return 0;
			const { pruneRetiredToolProjections } =
				await import("../services/tool-projection-sync");
			return pruneRetiredToolProjections(coreDb(env), appId);
		},
	);
}

export function snapshotToolContractsStep(
	step: WorkflowStep,
	env: CloudflareEnv,
) {
	return step.do(
		"snapshot organization gateway tool contracts",
		{ retries: { limit: 2, delay: "5 seconds" }, timeout: "5 minutes" },
		async () => {
			const { snapshotOrganizationGatewayToolContracts } =
				await import("../services/gateway-tool-contract-snapshot");
			try {
				return await snapshotOrganizationGatewayToolContracts(
					coreDb(env),
					env.R2_BUCKET,
				);
			} catch (error) {
				// The engine records only name and message, so a query error's
				// provider cause would be lost. Append its fixed-phrase class.
				const { safeErrorClassification } =
					await import("../lib/safe-log-metadata");
				const { causeChain } = safeErrorClassification(error);
				if (error instanceof Error && causeChain)
					error.message += `\ncause: ${JSON.stringify(causeChain)}`;
				throw error;
			}
		},
	);
}

export async function publishToolSchemaSyncSteps(
	step: WorkflowStep,
	env: CloudflareEnv,
	appId: string,
	options: { changed: boolean; reconcileRelease: boolean },
) {
	const publication = await step.do(
		"purge aggregate tool cache",
		{ retries: { limit: 2, delay: "5 seconds" }, timeout: "30 seconds" },
		async () => {
			const { reconcileToolMetadataPublication } =
				await import("../services/tool-metadata-publication");
			return reconcileToolMetadataPublication(coreDb(env), env, options);
		},
	);
	if (publication.published) {
		await step.do(
			"publish tool list changed",
			{ retries: { limit: 2, delay: "5 seconds" }, timeout: "30 seconds" },
			async () => {
				const { publishMcpListChangedEvents } =
					await import("../lib/mcp-cache-invalidation");
				await publishMcpListChangedEvents(
					env,
					{ apps: await listMcpInventoryApps(coreDb(env), [appId]) },
					[
						"notifications/tools/list_changed",
						"notifications/resources/list_changed",
					],
					// The step above purged it; a second purge seconds later made
					// every gateway rebuild its tool lists twice per release.
					{ aggregatePurged: true },
				);
				return { published: true };
			},
		);
	}
}
