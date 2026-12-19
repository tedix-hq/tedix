import {
	AppGatingMetadataSchema,
	type EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { DbClient } from "@tedix/db/client";
import {
	getEnabledToolIdsForApp,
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
	const orgState = await buildOrgState(db, orgId, env, descopeUserId);
	const appsResult = await getOrgAppsWithGating(db, orgId);

	const results: Array<{
		appId: string;
		appName: string;
		result: EligibilityResult;
	}> = [];

	for (const app of appsResult) {
		if (!app.gatingMetadata) {
			const toolIds = await getEnabledToolIdsForApp(db, app.id);
			results.push({
				appId: app.id,
				appName: app.name,
				result: {
					eligible: true,
					degraded: false,
					missing: [],
					availableTools: toolIds,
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
