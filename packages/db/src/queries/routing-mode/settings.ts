import { and, desc, eq, or } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	routingModeSettings,
	type RoutingModeSettingRow,
} from "../../schema/routing-mode";

type Scope = RoutingModeSettingRow["scope"];
type Mode = RoutingModeSettingRow["mode"];

export async function listRoutingModeSettings(
	db: DbQueryClient,
	organizationId: string,
): Promise<RoutingModeSettingRow[]> {
	return db
		.select()
		.from(routingModeSettings)
		.where(eq(routingModeSettings.organizationId, organizationId))
		.orderBy(desc(routingModeSettings.updatedAt))
		.limit(500);
}

/** The organization row and any pins on the given project and Work Item. */
export async function readRoutingModeScopes(
	db: DbQueryClient,
	params: {
		organizationId: string;
		projectId?: string | null;
		workItemId?: string | null;
	},
): Promise<RoutingModeSettingRow[]> {
	const scopes = [
		and(
			eq(routingModeSettings.scope, "organization"),
			eq(routingModeSettings.scopeId, params.organizationId),
		),
		params.projectId
			? and(
					eq(routingModeSettings.scope, "project"),
					eq(routingModeSettings.scopeId, params.projectId),
				)
			: undefined,
		params.workItemId
			? and(
					eq(routingModeSettings.scope, "work_item"),
					eq(routingModeSettings.scopeId, params.workItemId),
				)
			: undefined,
	].filter(Boolean);
	return db
		.select()
		.from(routingModeSettings)
		.where(
			and(
				eq(routingModeSettings.organizationId, params.organizationId),
				or(...scopes),
			),
		);
}

export async function upsertRoutingModeSetting(
	db: DbQueryClient,
	params: {
		organizationId: string;
		scope: Scope;
		scopeId: string;
		mode: Mode;
		economySuccessFloor?: number | null;
		label?: string | null;
		updatedBy: string | null;
		now: string;
	},
): Promise<void> {
	const values = {
		mode: params.mode,
		label: params.label ?? null,
		updatedBy: params.updatedBy,
		updatedAt: params.now,
		...(params.economySuccessFloor !== undefined
			? { economySuccessFloor: params.economySuccessFloor }
			: {}),
	};
	const settings = coreTable(db, routingModeSettings);
	await db
		.insert(settings)
		.values({
			organizationId: params.organizationId,
			scope: params.scope,
			scopeId: params.scopeId,
			...values,
		})
		.onConflictDoUpdate({
			target: [settings.organizationId, settings.scope, settings.scopeId],
			set: values,
		});
}

export async function deleteRoutingModeSetting(
	db: DbQueryClient,
	params: { organizationId: string; scope: Scope; scopeId: string },
): Promise<void> {
	await db
		.delete(routingModeSettings)
		.where(
			and(
				eq(routingModeSettings.organizationId, params.organizationId),
				eq(routingModeSettings.scope, params.scope),
				eq(routingModeSettings.scopeId, params.scopeId),
			),
		);
}
