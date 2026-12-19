import type {
	ConnectorState,
	OrgState,
	PlanTier,
} from "@tedix/api-contract/schemas/app-gating";
import { getManagementClient } from "@tedix/auth/client";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import type { DescopeEnv } from "@tedix/auth/types";
import type { DbClient } from "@tedix/db/client";
import {
	getInstalledToolIdsForOrg,
	getOrgForGating,
} from "@tedix/db/queries/app-gating";
import {
	getRuntimeEntitlement,
	runtimeEntitlementIsActive,
} from "@tedix/db/queries/runtime-entitlements";
import { parseJsonRecord } from "./json-record";
import { safeExceptionTopology } from "./safe-log-metadata";

export type GatingDescopeEnv = {
	DESCOPE_PROJECT_ID?: string;
	DESCOPE_MANAGEMENT_KEY?: string;
	DESCOPE_BASE_URL?: string;
};

function mapRuntimeProfileToGatingPlan(
	profileKey: string | null | undefined,
	active: boolean,
): PlanTier {
	if (!active) return "free";

	switch (profileKey) {
		case "starter":
		case "solo":
			return "starter";
		case "growth":
		case "business":
		case "startup":
		case "agency":
			return "pro";
		case "enterprise":
		case "group":
			return "enterprise";
		default:
			return "free";
	}
}

function hasDescopeManagementEnv(
	env: GatingDescopeEnv | undefined,
): env is DescopeEnv {
	return Boolean(env?.DESCOPE_PROJECT_ID && env?.DESCOPE_MANAGEMENT_KEY);
}

async function resolveDescopeConnectors(
	env: GatingDescopeEnv | undefined,
	tenantId: string | null | undefined,
	userId?: string,
): Promise<ConnectorState[]> {
	if (!tenantId || !hasDescopeManagementEnv(env)) return [];

	try {
		const client = getManagementClient(env);
		const response =
			await client.management.outboundApplication.loadAllApplications();
		if (!response.ok || !response.data) return [];

		return Promise.all(
			response.data.map(async (app) => {
				const [tenantToken, userToken] = await Promise.all([
					fetchTenantConnectionToken(client, app.id, tenantId).catch(
						() => null,
					),
					userId
						? fetchConnectionToken(client, app.id, userId, tenantId).catch(
								() => null,
							)
						: Promise.resolve(null),
				]);
				const token = tenantToken ?? userToken;
				const scopes = Array.from(
					new Set([
						...(tenantToken?.scopes ?? []),
						...(userToken?.scopes ?? []),
					]),
				);
				const expiresAt = Math.max(
					tenantToken?.expiresAt ?? 0,
					userToken?.expiresAt ?? 0,
				);

				return {
					provider: app.id,
					active: Boolean(token),
					scopes,
					tokenExpiresAt: expiresAt > 0 ? expiresAt : undefined,
				};
			}),
		);
	} catch (error) {
		console.warn("[AppGating] Descope connector state unavailable", {
			exception: safeExceptionTopology(error),
		});
		return [];
	}
}

export async function buildOrgState(
	db: DbClient,
	orgId: string,
	env?: GatingDescopeEnv,
	descopeUserId?: string,
): Promise<OrgState> {
	const [orgResult, entitlement] = await Promise.all([
		getOrgForGating(db, orgId),
		getRuntimeEntitlement(db, orgId),
	]);
	const entitlementActive = Boolean(
		entitlement && runtimeEntitlementIsActive(entitlement, Date.now()),
	);
	const plan = mapRuntimeProfileToGatingPlan(
		entitlement?.profile.key,
		entitlementActive,
	);
	const entitlements = entitlementActive
		? (entitlement?.grants
				.filter((grant) => grant.status === "active")
				.map((grant) => grant.key) ?? [])
		: [];

	let features: string[] = [];
	if (orgResult?.features) {
		try {
			const parsed = parseJsonRecord(orgResult.features);
			features = Object.entries(parsed)
				.filter(([_, v]) => v === true)
				.map(([k]) => k);
		} catch {
			features = [];
		}
	}

	const connectors = await resolveDescopeConnectors(
		env,
		orgResult?.descopeTenantId,
		descopeUserId,
	);
	const installedTools = await getInstalledToolIdsForOrg(db, orgId);

	return {
		orgId,
		plan,
		entitlements,
		connectors,
		features,
		installedTools,
	};
}
