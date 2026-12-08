import { and, desc, eq, or } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	routingDecisions,
	routingModeSettings,
	type RoutingDecisionRow,
	type RoutingModeSettingRow,
} from "../schema/routing-mode";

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
	await db
		.insert(routingModeSettings)
		.values({
			organizationId: params.organizationId,
			scope: params.scope,
			scopeId: params.scopeId,
			...values,
		})
		.onConflictDoUpdate({
			target: [
				routingModeSettings.organizationId,
				routingModeSettings.scope,
				routingModeSettings.scopeId,
			],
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

export async function insertRoutingDecision(
	db: DbQueryClient,
	row: RoutingDecisionRow,
): Promise<void> {
	await db.insert(routingDecisions).values(row).onConflictDoNothing();
}

export async function listRecentRoutingDecisions(
	db: DbQueryClient,
	params: { organizationId: string; limit: number },
): Promise<RoutingDecisionRow[]> {
	return db
		.select()
		.from(routingDecisions)
		.where(eq(routingDecisions.organizationId, params.organizationId))
		.orderBy(desc(routingDecisions.createdAt))
		.limit(Math.min(Math.max(params.limit, 1), 100));
}
