import {
	AppGatingMetadataSchema,
	type RuntimeToolInfo,
} from "@tedix/api-contract/schemas/app-gating";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { getManagementClient } from "@tedix/auth/client";
import { getOperableApps } from "@tedix/auth/fga";
import type { DescopeEnv } from "@tedix/auth/types";
import type { DbClient } from "@tedix/db/client";
import {
	getAppsWithGatingByIds,
	getEnabledToolDetailsForApps,
	getOrgAppsWithGating,
} from "@tedix/db/queries/app-gating";
import { checkAppEligibility } from "./app-gating-evaluation";
import { buildOrgState, type GatingDescopeEnv } from "./app-gating-org-state";
import { parseJsonRecord } from "./json-record";

export async function getRuntimeTools(
	db: DbClient,
	_tediId: string,
	orgId: string,
	env?: GatingDescopeEnv,
	descopeUserId?: string,
): Promise<RuntimeToolInfo[]> {
	// Get apps assigned to this tedi via FGA.
	let appIds: string[] = [];
	if (descopeUserId && env?.DESCOPE_MANAGEMENT_KEY) {
		const mgmt = getManagementClient({
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID ?? "",
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		} satisfies DescopeEnv);
		const orgApps = await getOrgAppsWithGating(db, orgId);
		appIds = await getOperableApps(
			mgmt,
			descopeUserId,
			orgApps.map((a) => a.id),
		);
	}
	const assignmentsResult = await getAppsWithGatingByIds(db, appIds, orgId);
	const orgState = await buildOrgState(
		db,
		orgId,
		assignmentsResult,
		env,
		descopeUserId,
	);
	const toolsByApp = Map.groupBy(
		await getEnabledToolDetailsForApps(
			db,
			assignmentsResult.map((app) => app.id),
		),
		({ appId }) => appId,
	);
	const tools: RuntimeToolInfo[] = [];

	function parseToolInputSchema(raw: unknown): Record<string, JsonValue> {
		try {
			return parseJsonRecord(raw);
		} catch {
			return {};
		}
	}

	for (const app of assignmentsResult) {
		const appToolsResult = toolsByApp.get(app.id) ?? [];

		if (!app.gatingMetadata) {
			for (const tool of appToolsResult) {
				const inputSchema = parseToolInputSchema(tool.inputSchema);
				tools.push({
					name: tool.toolId,
					description: tool.description ?? tool.title,
					inputSchema,
					available: true,
				});
			}
			continue;
		}

		try {
			const raw = parseJsonRecord(app.gatingMetadata);
			const parsed = AppGatingMetadataSchema.safeParse(raw);
			if (!parsed.success) {
				// Fail closed and mark every tool from this app unavailable.
				for (const tool of appToolsResult) {
					const inputSchema = parseToolInputSchema(tool.inputSchema);
					tools.push({
						name: tool.toolId,
						description: tool.description ?? tool.title,
						inputSchema,
						available: false,
						unavailableReason: `Invalid app gating metadata: ${parsed.error.message}`,
					});
				}
				continue;
			}
			const result = checkAppEligibility(parsed.data, orgState);
			const availableSet = new Set(result.availableTools);

			for (const tool of appToolsResult) {
				const inputSchema = parseToolInputSchema(tool.inputSchema);
				tools.push({
					name: tool.toolId,
					description: tool.description ?? tool.title,
					inputSchema,
					available: availableSet.has(tool.toolId),
					unavailableReason: availableSet.has(tool.toolId)
						? undefined
						: result.unavailableTools.find((t) => t.name === tool.toolId)
								?.reason,
				});
			}
		} catch {
			for (const tool of appToolsResult) {
				const inputSchema = parseToolInputSchema(tool.inputSchema);
				tools.push({
					name: tool.toolId,
					description: tool.description ?? tool.title,
					inputSchema,
					available: false,
					unavailableReason: "Invalid app gating metadata",
				});
			}
		}
	}

	return tools;
}
