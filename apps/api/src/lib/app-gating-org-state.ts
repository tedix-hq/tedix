import {
	AppGatingMetadataSchema,
	type ConnectorState,
	type OrgState,
	type PlanTier,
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

/** The connections the apps' requirements name; malformed metadata names none. */
function requiredConnections(
	apps: readonly { gatingMetadata: unknown }[],
): string[] {
	return [
		...new Set(
			apps.flatMap(({ gatingMetadata }) => {
				if (!gatingMetadata) return [];
				try {
					const { requires } = AppGatingMetadataSchema.parse(
						parseJsonRecord(gatingMetadata),
					).tedix;
					return [
						...(requires.connectors ?? []),
						...Object.keys(requires.scopes ?? {}),
					];
				} catch {
					return [];
				}
			}),
		),
	];
}

async function resolveDescopeConnectors(
	env: GatingDescopeEnv | undefined,
	required: readonly string[],
	tenantId: string | null | undefined,
	userId?: string,
): Promise<ConnectorState[]> {
	if (!required.length || !tenantId || !hasDescopeManagementEnv(env)) return [];

	try {
		const client = getManagementClient(env);
		return await Promise.all(
			required.map(async (provider) => {
				const [tenantToken, userToken] = await Promise.all([
					fetchTenantConnectionToken(client, provider, tenantId).catch(
						() => null,
					),
					userId
						? fetchConnectionToken(client, provider, userId, tenantId).catch(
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
					provider,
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
	/** The apps to check; only the connections they require are read. */
	apps: readonly { gatingMetadata: unknown }[],
	env?: GatingDescopeEnv,
	descopeUserId?: string,
): Promise<OrgState> {
	const [orgResult, entitlement, installedTools] = await Promise.all([
		getOrgForGating(db, orgId),
		getRuntimeEntitlement(db, orgId),
		getInstalledToolIdsForOrg(db, orgId),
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
		requiredConnections(apps),
		orgResult?.descopeTenantId,
		descopeUserId,
	);

	return {
		orgId,
		plan,
		entitlements,
		connectors,
		features,
		installedTools,
	};
}
