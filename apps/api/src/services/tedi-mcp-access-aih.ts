import type {
	TediAppAssignment,
	TediAppAssignmentRole,
} from "@tedix/api-contract/schemas/tedi-app-assignments";
import type { App } from "@tedix/db/schema/apps";
import type { Tedi } from "@tedix/db/schema/tedis";

type AihManagementEnv = {
	DESCOPE_PROJECT_ID: string;
	DESCOPE_MANAGEMENT_KEY: string;
};

export type AihSyncEnv = AihManagementEnv & {
	SECRETS_MASTER_KEY: string;
};

export function requireAihManagementEnv(env: CloudflareEnv): AihManagementEnv {
	if (!env.DESCOPE_PROJECT_ID || !env.DESCOPE_MANAGEMENT_KEY) {
		throw new Error("Descope AIH management credentials are not configured");
	}
	return {
		DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
	};
}

export function requireAihSyncEnv(env: CloudflareEnv): AihSyncEnv {
	const aihEnv = requireAihManagementEnv(env);
	if (!env.SECRETS_MASTER_KEY) {
		throw new Error("SECRETS_MASTER_KEY not configured");
	}
	return {
		...aihEnv,
		SECRETS_MASTER_KEY: env.SECRETS_MASTER_KEY,
	};
}

export function assignmentFromRows(params: {
	orgId: string;
	tedi: Tedi;
	app: App;
	role: TediAppAssignmentRole;
	now: string;
}): TediAppAssignment {
	return {
		id: `fga:${params.tedi.id}:${params.app.id}`,
		organizationId: params.orgId,
		appId: params.app.id,
		tediId: params.tedi.id,
		role: params.role,
		assignedBy: null,
		createdAt: String(params.tedi.createdAt ?? params.now),
		updatedAt: String(params.tedi.updatedAt ?? params.now),
	};
}

export function appHasAihMcpResource(app: Pick<App, "metadata">): boolean {
	const metadata = app.metadata;
	if (!metadata || typeof metadata !== "object") return false;
	const mcpConfig = (metadata as { mcpConfig?: unknown }).mcpConfig;
	if (!mcpConfig || typeof mcpConfig !== "object") return false;
	const descopeResourceId = (mcpConfig as { descopeResourceId?: unknown })
		.descopeResourceId;
	return (
		typeof descopeResourceId === "string" && descopeResourceId.trim().length > 0
	);
}

export function shouldScanNonAihAssignment(input: {
	includeNonAih?: boolean;
	appId?: string;
	appSlug?: string;
}): boolean {
	return Boolean(input.includeNonAih || input.appId || input.appSlug);
}
