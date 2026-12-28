import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	providerWidgetAllowsTedi,
	readEmbeddedWidgetAccess,
	type EmbeddedWidgetAccessPolicy,
} from "@tedix/api-contract/schemas/embedded-widget-access";
import { and, eq, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { providerInstallations } from "../schema-pg/tables/routing";
import type {
	NewProviderInstallation,
	ProviderInstallation,
} from "../schema/provider-installations";
import {
	getProviderInstallationById as readProviderInstallationById,
	listRecentProviderInstallations,
} from "./provider-installation-reads";
import * as portableWebMcp from "./provider-portable-webmcp-profiles";

// Keep the original query entry points available to existing callers.
export type PortableWebMcpProfileRevision =
	portableWebMcp.PortableWebMcpProfileRevision;
export type ProviderPortableWebMcpConfiguration =
	portableWebMcp.ProviderPortableWebMcpConfiguration;

export function listProviderPortableWebMcpConfigurations(
	db: DbQueryClient,
	providerOrganizationId: string,
): Promise<ProviderPortableWebMcpConfiguration[]> {
	return portableWebMcp.listProviderPortableWebMcpConfigurations(
		db,
		providerOrganizationId,
	);
}

export function iterateProviderAppPortableWebMcpConfigurations(
	db: DbQueryClient,
	providerOrganizationId: string,
	providerAppId: string,
): AsyncGenerator<ProviderPortableWebMcpConfiguration> {
	return portableWebMcp.iterateProviderAppPortableWebMcpConfigurations(
		db,
		providerOrganizationId,
		providerAppId,
	);
}

export function publishProviderPortableWebMcpProfile(
	db: DbClient,
	input: Parameters<
		typeof portableWebMcp.publishProviderPortableWebMcpProfile
	>[1],
): Promise<ProviderPortableWebMcpConfiguration | null | "conflict"> {
	return portableWebMcp.publishProviderPortableWebMcpProfile(db, input);
}

export function getProviderInstallationById(
	db: DbClient,
	input: { organizationId: string; installationId: string },
): Promise<ProviderInstallation | undefined> {
	return readProviderInstallationById(db, input);
}

export async function hasProviderInstallationForWorkspace(
	db: DbQueryClient,
	params: { organizationId: string; workspaceId: string },
): Promise<boolean> {
	const [row] = await db
		.select({ id: providerInstallations.id })
		.from(providerInstallations)
		.where(
			and(
				eq(providerInstallations.customerOrganizationId, params.organizationId),
				eq(providerInstallations.primaryWorkspaceId, params.workspaceId),
			),
		)
		.limit(1);
	return row !== undefined;
}

export async function provisionProviderInstallation(
	db: DbClient,
	input: NewProviderInstallation,
): Promise<ProviderInstallation> {
	const now = new Date().toISOString();
	const [row] = await db
		.insert(providerInstallations)
		.values({ ...input, updatedAt: now })
		.onConflictDoUpdate({
			target: [
				providerInstallations.providerOrganizationId,
				providerInstallations.providerAppId,
				providerInstallations.externalTenantId,
			],
			set: {
				providerApiKeyId: input.providerApiKeyId,
				customerOrganizationId: input.customerOrganizationId,
				primaryWorkspaceId: input.primaryWorkspaceId,
				primaryTediId: input.primaryTediId,
				allowedOrigin: input.allowedOrigin,
				hostTenantArgument: input.hostTenantArgument,
				hostTenantNamespace: input.hostTenantNamespace,
				status: "active",
				provisionedBy: input.provisionedBy,
				provenance: input.provenance,
				updatedAt: now,
				pausedAt: null,
			},
		})
		.returning();
	if (!row) throw new Error("Provider installation upsert returned no row");
	return row;
}

export async function getProviderInstallation(
	db: DbClient,
	input: {
		providerOrganizationId: string;
		providerAppId: string;
		externalTenantId: string;
	},
): Promise<ProviderInstallation | undefined> {
	const [row] = await db
		.select()
		.from(providerInstallations)
		.where(
			and(
				eq(
					providerInstallations.providerOrganizationId,
					input.providerOrganizationId,
				),
				eq(providerInstallations.providerAppId, input.providerAppId),
				eq(providerInstallations.externalTenantId, input.externalTenantId),
			),
		)
		.limit(1);
	return row;
}

export async function resolveActiveProviderInstallation(
	db: DbClient,
	input: {
		providerOrganizationId: string;
		providerApiKeyId: string;
		externalTenantId: string;
	},
): Promise<ProviderInstallation | undefined> {
	const [row] = await db
		.select()
		.from(providerInstallations)
		.where(
			and(
				eq(
					providerInstallations.providerOrganizationId,
					input.providerOrganizationId,
				),
				eq(providerInstallations.providerApiKeyId, input.providerApiKeyId),
				eq(providerInstallations.externalTenantId, input.externalTenantId),
				eq(providerInstallations.status, "active"),
			),
		)
		.limit(1);
	return row;
}

/** Resolve the exact signed embedded authority used for outcome attribution. */
export async function resolveActiveProviderInstallationForOutcome(
	db: DbClient,
	input: {
		installationId: string;
		providerAppId: string;
		customerOrganizationId: string;
		primaryTediId: string;
		externalTenantId: string;
		allowedOrigin: string;
	},
): Promise<ProviderInstallation | undefined> {
	const [row] = await db
		.select()
		.from(providerInstallations)
		.where(
			and(
				eq(providerInstallations.id, input.installationId),
				eq(providerInstallations.providerAppId, input.providerAppId),
				eq(
					providerInstallations.customerOrganizationId,
					input.customerOrganizationId,
				),
				eq(providerInstallations.externalTenantId, input.externalTenantId),
				eq(providerInstallations.allowedOrigin, input.allowedOrigin),
				eq(providerInstallations.status, "active"),
			),
		)
		.limit(1);
	return row && providerWidgetAllowsTedi(row, input.primaryTediId)
		? row
		: undefined;
}

export async function setProviderInstallationPaused(
	db: DbClient,
	input: {
		organizationId: string;
		installationId: string;
		paused: boolean;
	},
): Promise<ProviderInstallation | undefined> {
	const now = new Date().toISOString();
	const [row] = await db
		.update(providerInstallations)
		.set({
			status: input.paused ? "paused" : "active",
			pausedAt: input.paused ? now : null,
			updatedAt: now,
		})
		.where(
			and(
				eq(providerInstallations.id, input.installationId),
				eq(providerInstallations.providerOrganizationId, input.organizationId),
			),
		)
		.returning();
	return row;
}

export async function listProviderWidgetInstallations(
	db: DbQueryClient,
	organizationId: string,
) {
	return listRecentProviderInstallations(db, organizationId);
}

export async function updateProviderWidgetAccess(
	db: DbClient,
	input: {
		organizationId: string;
		installationId: string;
		expectedRevision: number;
		policy: EmbeddedWidgetAccessPolicy;
		updatedBy: string;
	},
): Promise<ProviderInstallation | null | "conflict"> {
	const row = await getProviderInstallationById(db, input);
	if (!row) return null;
	const current = readEmbeddedWidgetAccess(row.provenance);
	if (current.revision !== input.expectedRevision) return "conflict";
	const now = new Date().toISOString();
	const next = {
		revision: current.revision + 1,
		policy: input.policy,
		updatedAt: now,
		updatedBy: input.updatedBy,
	};
	const rawHistory = row.provenance?.widgetAccessHistory;
	const history = Array.isArray(rawHistory) ? rawHistory : [];
	const provenance = {
		...row.provenance,
		widgetAccess: next,
		widgetAccessHistory: [...history, next].slice(-20),
	} as Record<string, JsonValue>;
	const [updated] = await db
		.update(providerInstallations)
		.set({ provenance, updatedAt: now })
		.where(
			and(
				eq(providerInstallations.id, input.installationId),
				eq(providerInstallations.providerOrganizationId, input.organizationId),
				row.provenance === null
					? isNull(providerInstallations.provenance)
					: eq(providerInstallations.provenance, row.provenance),
				eq(providerInstallations.updatedAt, row.updatedAt),
			),
		)
		.returning();
	return updated ?? "conflict";
}

/** Automatic onboarding must never reactivate or overwrite an existing installation. */
export async function createProviderInstallationIfAbsent(
	db: DbClient,
	input: NewProviderInstallation,
): Promise<ProviderInstallation> {
	await db
		.insert(providerInstallations)
		.values(input)
		.onConflictDoNothing({
			target: [
				providerInstallations.providerOrganizationId,
				providerInstallations.providerAppId,
				providerInstallations.externalTenantId,
			],
		});
	const row = await getProviderInstallation(db, input);
	if (!row) throw new Error("Provider installation insert returned no row");
	return row;
}
