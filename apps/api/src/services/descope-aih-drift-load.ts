import type { DescopeAihDriftReport } from "@tedix/api-contract/schemas/descope-aih";
import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import { loadAllDescopeMcpServers } from "@tedix/auth/aih-mcp-server";
import { getDescopeClient } from "@tedix/auth/descope";
import { queryTediRelations } from "@tedix/auth/fga-relation-queries";
import type { DbClient } from "@tedix/db/client";
import { listConnectionProviders } from "@tedix/db/queries/connection-providers";
import { loadDescopeAihD1SnapshotRows } from "@tedix/db/queries/descope-aih-drift";
import { buildDescopeAihDriftReport } from "./descope-aih-drift";
import {
	normalizeMcpConfig,
	stringOrNull,
	type DescopeAihDriftSnapshot,
	type DescopeClient,
	type DescopeFgaRelation,
	type DescopeOutboundApp,
} from "./descope-aih-drift-snapshot";

type DescopeManagementEnv = {
	DESCOPE_PROJECT_ID: string;
	DESCOPE_MANAGEMENT_KEY: string;
	DESCOPE_BASE_URL?: string;
	DESCOPE_FGA_CACHE_URL?: string;
};

// Unwraps an SDK SdkResponse to its data payload, preserving throw-on-error
// semantics so these audit reads fail loudly the same way.
function unwrapSdkResponse<T>(
	response: {
		ok: boolean;
		code?: number;
		data?: T;
		error?: { errorMessage?: string; errorDescription?: string };
	},
	label: string,
): T {
	if (!response.ok || response.data === undefined) {
		throw new Error(
			`Descope SDK request failed [${label}${response.code ? ` ${response.code}` : ""}]: ${
				response.error?.errorMessage ??
				response.error?.errorDescription ??
				"(no data)"
			}`,
		);
	}
	return response.data;
}

async function loadD1Snapshot(
	db: DbClient,
	organizationId?: string,
): Promise<Pick<DescopeAihDriftSnapshot, "d1Apps" | "d1Tedis">> {
	const { appRows, tediRows } = await loadDescopeAihD1SnapshotRows(
		db,
		organizationId,
	);

	return {
		d1Apps: appRows.map((app) => {
			const mcpConfig = normalizeMcpConfig(app.metadata);
			return {
				id: app.id,
				slug: app.slug,
				name: app.name,
				descopeResourceId: stringOrNull(mcpConfig.descopeResourceId),
				authMode: stringOrNull(mcpConfig.authMode),
				codeMode:
					typeof mcpConfig.codeMode === "boolean" ? mcpConfig.codeMode : null,
				connectionProviderId: stringOrNull(mcpConfig.connectionProviderId),
				metadata: app.metadata,
			};
		}),
		d1Tedis: tediRows.map((tedi) => ({
			id: tedi.id,
			slug: tedi.slug,
			name: tedi.name,
			descopeMcpResourceId: tedi.descopeMcpResourceId,
			descopeUserId: tedi.descopeUserId,
			mcpCapabilityProfile: tedi.mcpCapabilityProfile,
		})),
	};
}

export async function getDescopeAihDriftReport(params: {
	db: DbClient;
	env: DescopeManagementEnv;
	organizationId?: string;
	now?: Date;
}): Promise<DescopeAihDriftReport> {
	// Reused for both the SDK-backed tenant/role reads below and the FGA query.
	const descopeClient = getDescopeClient(params.env);
	const [
		allServers,
		outboundResponse,
		tenantsResponse,
		rolesResponse,
		d1Snapshot,
		providers,
	] = await Promise.all([
		loadAllDescopeMcpServers(params.env),
		descopeClient.management.outboundApplication.loadAllApplications(),
		descopeClient.management.tenant.loadAll(),
		descopeClient.management.role.loadAll(),
		loadD1Snapshot(params.db, params.organizationId),
		listConnectionProviders(params.db),
	]);
	const outboundApps = unwrapSdkResponse<DescopeOutboundApp[]>(
		outboundResponse,
		"outboundApplication.loadAllApplications",
	);
	const tenants = unwrapSdkResponse(tenantsResponse, "tenant.loadAll");
	const roles = unwrapSdkResponse(rolesResponse, "role.loadAll");
	const referencedServerIds = new Set(
		[
			...d1Snapshot.d1Apps.map((app) =>
				stringOrNull(normalizeMcpConfig(app.metadata).descopeResourceId),
			),
			...d1Snapshot.d1Tedis.map((tedi) => tedi.descopeMcpResourceId),
		].filter((id): id is string => Boolean(id)),
	);
	const referencedProviderIds = new Set(
		d1Snapshot.d1Apps
			.map((app) =>
				stringOrNull(normalizeMcpConfig(app.metadata).connectionProviderId),
			)
			.filter((id): id is string => Boolean(id)),
	);
	const servers = params.organizationId
		? allServers.filter((server) => referencedServerIds.has(server.id))
		: allServers;
	const scopedOutboundApps = params.organizationId
		? outboundApps.filter(
				(app) =>
					typeof app.id === "string" && referencedProviderIds.has(app.id),
			)
		: outboundApps;
	const scopedProviders = params.organizationId
		? providers.filter((provider) =>
				[provider.descopeAppId, ...(provider.descopeAppAliases ?? [])].some(
					(id) => Boolean(id && referencedProviderIds.has(id)),
				),
			)
		: providers;

	const clientsByServerId = new Map<string, DescopeClient[]>();
	await Promise.all(
		servers.map(async (server) => {
			const clients = await searchDescopeMcpServerClients(params.env, {
				mcpServerId: server.id,
			});
			clientsByServerId.set(server.id, clients);
		}),
	);

	let fgaRelations: DescopeFgaRelation[] = [];
	let fgaQueryError: string | null = null;
	const descopeUserIds = d1Snapshot.d1Tedis
		.map((tedi) => tedi.descopeUserId)
		.filter((id): id is string => Boolean(id));
	try {
		fgaRelations = await queryTediRelations(descopeClient, descopeUserIds);
	} catch (error) {
		fgaQueryError = error instanceof Error ? error.message : String(error);
	}
	if (params.organizationId) {
		const scopedAppIds = new Set(d1Snapshot.d1Apps.map((app) => app.id));
		fgaRelations = fgaRelations.filter(
			(relation) =>
				relation.namespace === "app" && scopedAppIds.has(relation.resource),
		);
	}

	return buildDescopeAihDriftReport({
		checkedAt: (params.now ?? new Date()).toISOString(),
		projectId: params.env.DESCOPE_PROJECT_ID,
		servers,
		clientsByServerId,
		outboundApps: scopedOutboundApps,
		tenants: params.organizationId ? [] : tenants,
		roles: params.organizationId ? [] : roles,
		fgaRelations,
		fgaQueryError,
		providers: scopedProviders,
		...d1Snapshot,
	});
}
