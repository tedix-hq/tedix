import {
	AppGatingMetadataSchema,
	type EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { DbClient } from "@tedix/db/client";
import {
	getEnabledToolIdsForApps,
	getOrgAppsWithGating,
} from "@tedix/db/queries/app-gating";
import { checkAppEligibility } from "./app-gating-evaluation";
import { buildOrgState, type GatingDescopeEnv } from "./app-gating-org-state";
import { parseJsonRecord } from "./json-record";

export async function checkInstalledAppsEligibility(
	db: DbClient,
	orgId: string,
	env?: GatingDescopeEnv,
	descopeUserId?: string,
): Promise<
	Array<{ appId: string; appName: string; result: EligibilityResult }>
> {
	const appsResult = await getOrgAppsWithGating(db, orgId);
	const orgState = await buildOrgState(
		db,
		orgId,
		appsResult,
		env,
		descopeUserId,
	);

	const toolsByApp = Map.groupBy(
		await getEnabledToolIdsForApps(
			db,
			appsResult.flatMap((app) => (app.gatingMetadata ? [] : [app.id])),
		),
		({ appId }) => appId,
	);

	const results: Array<{
		appId: string;
		appName: string;
		result: EligibilityResult;
	}> = [];

	for (const app of appsResult) {
		if (!app.gatingMetadata) {
			results.push({
				appId: app.id,
				appName: app.name,
				result: {
					eligible: true,
					degraded: false,
					missing: [],
					availableTools: (toolsByApp.get(app.id) ?? []).map(
						({ toolId }) => toolId,
					),
					unavailableTools: [],
				},
			});
			continue;
		}

		try {
			const raw = parseJsonRecord(app.gatingMetadata);
			const parsed = AppGatingMetadataSchema.safeParse(raw);
			if (!parsed.success) {
				results.push({
					appId: app.id,
					appName: app.name,
					result: {
						eligible: false,
						missing: [
							{
								type: "feature",
								key: "valid_gating_metadata",
								detail: `Invalid app gating metadata: ${parsed.error.message}`,
							},
						],
						degraded: false,
						availableTools: [],
						unavailableTools: [],
					},
				});
				continue;
			}
			results.push({
				appId: app.id,
				appName: app.name,
				result: checkAppEligibility(parsed.data, orgState),
			});
		} catch {
			// Fail closed on malformed metadata without skipping the other apps.
			results.push({
				appId: app.id,
				appName: app.name,
				result: {
					eligible: false,
					missing: [
						{
							type: "feature",
							key: "valid_gating_metadata",
							detail: "Invalid app gating metadata: failed to parse JSON",
						},
					],
					degraded: false,
					availableTools: [],
					unavailableTools: [],
				},
			});
		}
	}

	return results;
}
