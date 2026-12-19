import type { EligibilityResult } from "@tedix/api-contract/schemas/app-gating";
import { AppGatingMetadataSchema } from "@tedix/api-contract/schemas/app-gating";
import type { DbClient } from "@tedix/db/client";
import {
	getAppGatingMetadata,
	getEnabledToolIdsForApp,
} from "@tedix/db/queries/app-gating";
import { checkAppEligibility } from "./app-gating-evaluation";
import { buildOrgState, type GatingDescopeEnv } from "./app-gating-org-state";
import { parseJsonRecord } from "./json-record";

export async function checkAppEligibilityById(
	db: DbClient,
	appId: string,
	orgId: string,
	env?: GatingDescopeEnv,
	descopeUserId?: string,
): Promise<EligibilityResult> {
	const app = await getAppGatingMetadata(db, { appId, organizationId: orgId });

	if (!app)
		return {
			eligible: true,
			degraded: false,
			missing: [],
			availableTools: [],
			unavailableTools: [],
		};
	if (!app.gatingMetadata) {
		const toolIds = await getEnabledToolIdsForApp(db, appId);
		return {
			eligible: true,
			degraded: false,
			missing: [],
			availableTools: toolIds,
			unavailableTools: [],
		};
	}

	let parsed: unknown;
	try {
		parsed = parseJsonRecord(app.gatingMetadata);
	} catch {
		return {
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
		};
	}

	const validated = AppGatingMetadataSchema.safeParse(parsed);
	if (!validated.success) {
		return {
			eligible: false,
			missing: [
				{
					type: "feature",
					key: "valid_gating_metadata",
					detail: `Invalid app gating metadata: ${validated.error.message}`,
				},
			],
			degraded: false,
			availableTools: [],
			unavailableTools: [],
		};
	}

	const orgState = await buildOrgState(db, orgId, env, descopeUserId);
	return checkAppEligibility(validated.data, orgState);
}

export async function checkInstallEligibility(
	db: DbClient,
	appId: string,
	orgId: string,
	env?: GatingDescopeEnv,
	descopeUserId?: string,
): Promise<EligibilityResult & { installable: boolean }> {
	const result = await checkAppEligibilityById(
		db,
		appId,
		orgId,
		env,
		descopeUserId,
	);

	// Other requirements can keep tools inactive without blocking installation.
	const planBlocked = result.missing.some((m) => m.type === "plan");

	return {
		...result,
		installable: !planBlocked,
	};
}
