import type { ResolvedRoutingMode } from "@tedix/api-contract/schemas/routing-mode";
import { resolveRoutingMode } from "@tedix/api-contract/utils/routing-mode";
import { readRoutingModeScopes } from "@tedix/db/queries/routing-mode/settings";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../orpc";

/**
 * The mode for a Work Item (with its project) or a project in this
 * organization, with the stored Work's title, priority and risk.
 */
export async function resolveRoutingModeFor(
	db: BaseContext["db"],
	params: {
		organizationId: string;
		workItemId?: string;
		projectId?: string;
		defaultOnSettingsError?: boolean;
	},
): Promise<
	ResolvedRoutingMode & {
		workTitle: string | null;
		workVersion: number | null;
		workLabels: { priority: string; risk: string } | null;
		/** Whether the Work is a check of other Work; null without Work. */
		workIsCheck: boolean | null;
		profileProjectId: string | null;
		profileOwnerId: string | null;
	}
> {
	const item = params.workItemId
		? await getWorkItemById(db, params.workItemId, params.organizationId)
		: null;
	const projectId = item?.projectId ?? params.projectId ?? null;
	const rows = await readRoutingModeScopes(db, {
		organizationId: params.organizationId,
		projectId,
		workItemId: item?.id ?? null,
	}).catch((error: unknown) => {
		if (!params.defaultOnSettingsError) throw error;
		return [];
	});
	const find = (scope: string, id: string | null) =>
		id
			? rows.find((row) => row.scope === scope && row.scopeId === id)
			: undefined;
	const organization = find("organization", params.organizationId);
	return {
		...resolveRoutingMode({
			organization: organization
				? {
						mode: organization.mode,
						economySuccessFloor: organization.economySuccessFloor,
					}
				: undefined,
			project: find("project", projectId)?.mode,
			workItem: find("work_item", item?.id ?? null)?.mode,
		}),
		profileProjectId: projectId,
		profileOwnerId:
			item?.accountableOwnerType === "user" ? item.accountableOwnerId : null,
		workTitle: item?.title?.slice(0, 200) ?? null,
		workVersion: item?.version ?? null,
		workLabels: item ? { priority: item.priority, risk: item.riskLevel } : null,
		workIsCheck: item ? item.metadata?.reviewStep === "check" : null,
	};
}
