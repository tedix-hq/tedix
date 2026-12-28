import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, asc, eq, gt } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { providerInstallations } from "../schema-pg/tables/routing";
import type { ProviderInstallation } from "../schema/provider-installations";
import {
	getProviderInstallationById,
	listRecentProviderInstallations,
	PROVIDER_INSTALLATION_LIST_LIMIT,
} from "./provider-installation-reads";

export interface PortableWebMcpProfileRevision {
	revision: number;
	profile: PortableWebMcpProfile;
	changeSummary: string;
	publishedAt: string;
	publishedBy: string;
}

export interface ProviderPortableWebMcpConfiguration {
	installationId: string;
	providerAppId: string;
	externalTenantId: string;
	hostTenantNamespace: string;
	hostTenantArgument: string;
	revision: number;
	profile: PortableWebMcpProfile | null;
	history: PortableWebMcpProfileRevision[];
}

function readPortableWebMcpConfiguration(
	installation: ProviderInstallation,
): ProviderPortableWebMcpConfiguration {
	const raw = installation.provenance?.portableWebMcp;
	const value =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, JsonValue>)
			: null;
	const revision =
		value && Number.isSafeInteger(value.revision) && Number(value.revision) > 0
			? Number(value.revision)
			: 0;
	const profile =
		value?.profile && typeof value.profile === "object"
			? (value.profile as PortableWebMcpProfile)
			: null;
	const history = Array.isArray(value?.history)
		? (value.history as unknown as PortableWebMcpProfileRevision[]).filter(
				(entry) =>
					isRecord(entry) &&
					Number.isSafeInteger(entry.revision) &&
					entry.revision > 0 &&
					Boolean(entry.profile),
			)
		: [];
	return {
		installationId: installation.id,
		providerAppId: installation.providerAppId,
		externalTenantId: installation.externalTenantId,
		hostTenantNamespace: installation.hostTenantNamespace,
		hostTenantArgument: installation.hostTenantArgument,
		revision,
		profile,
		history,
	};
}

export async function listProviderPortableWebMcpConfigurations(
	db: DbQueryClient,
	providerOrganizationId: string,
): Promise<ProviderPortableWebMcpConfiguration[]> {
	const rows = await listRecentProviderInstallations(
		db,
		providerOrganizationId,
	);
	return rows.map(readPortableWebMcpConfiguration);
}

export async function* iterateProviderAppPortableWebMcpConfigurations(
	db: DbQueryClient,
	providerOrganizationId: string,
	providerAppId: string,
): AsyncGenerator<ProviderPortableWebMcpConfiguration> {
	// Profile updates change updatedAt. Page by the stable tenant key instead.
	const { externalTenantId } = providerInstallations;
	let afterTenantId: string | undefined;
	while (true) {
		const rows = await db
			.select()
			.from(providerInstallations)
			.where(
				and(
					eq(
						providerInstallations.providerOrganizationId,
						providerOrganizationId,
					),
					eq(providerInstallations.providerAppId, providerAppId),
					afterTenantId === undefined
						? undefined
						: gt(externalTenantId, afterTenantId),
				),
			)
			.orderBy(asc(externalTenantId))
			.limit(PROVIDER_INSTALLATION_LIST_LIMIT);

		for (const row of rows) {
			yield readPortableWebMcpConfiguration(row);
		}
		const last = rows.at(-1);
		if (!last || rows.length < PROVIDER_INSTALLATION_LIST_LIMIT) return;
		afterTenantId = last.externalTenantId;
	}
}

export async function publishProviderPortableWebMcpProfile(
	db: DbQueryClient,
	input: {
		providerOrganizationId: string;
		installationId: string;
		expectedRevision: number;
		profile: PortableWebMcpProfile;
		changeSummary: string;
		publishedBy: string;
	},
): Promise<ProviderPortableWebMcpConfiguration | null | "conflict"> {
	const existing = await getProviderInstallationById(db, {
		organizationId: input.providerOrganizationId,
		installationId: input.installationId,
	});
	if (!existing) return null;
	const current = readPortableWebMcpConfiguration(existing);
	if (current.revision !== input.expectedRevision) return "conflict";
	const now = new Date().toISOString();
	const nextRevision: PortableWebMcpProfileRevision = {
		revision: current.revision + 1,
		profile: input.profile,
		changeSummary: input.changeSummary,
		publishedAt: now,
		publishedBy: input.publishedBy,
	};
	const provenance = {
		...(existing.provenance ?? {}),
		portableWebMcp: {
			revision: nextRevision.revision,
			profile: input.profile,
			history: [...current.history, nextRevision].slice(-20),
		},
	} as unknown as Record<string, JsonValue>;
	const [updated] = await db
		.update(providerInstallations)
		.set({ provenance, updatedAt: now })
		.where(
			and(
				eq(providerInstallations.id, input.installationId),
				eq(
					providerInstallations.providerOrganizationId,
					input.providerOrganizationId,
				),
				eq(providerInstallations.updatedAt, existing.updatedAt),
			),
		)
		.returning();
	return updated ? readPortableWebMcpConfiguration(updated) : "conflict";
}
