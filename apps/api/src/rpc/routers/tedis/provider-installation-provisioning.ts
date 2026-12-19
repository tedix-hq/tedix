import type { tedisContract } from "@tedix/api-contract/contracts/tedis";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RouterContractClient } from "@tedix/api-contract/types";
import { getApiKeyAuthorityById } from "@tedix/db/queries/api-keys/reads";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import {
	createProviderInstallationIfAbsent,
	getProviderInstallation,
	provisionProviderInstallation,
} from "@tedix/db/queries/provider-installations";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";

type ProvisionInstallationInput = Omit<
	Parameters<
		RouterContractClient<typeof tedisContract>["provisionProviderInstallation"]
	>[0],
	"provenance"
> & { provenance?: Record<string, JsonValue> };

export async function validateProviderInstallationIdentity(
	context: BaseContext,
	input: Pick<
		ProvisionInstallationInput,
		"providerOrganizationId" | "providerAppId" | "providerApiKeyId"
	>,
) {
	const [providerApp, providerApiKey] = await Promise.all([
		getAppByIdForOrganization(
			context.db,
			input.providerAppId,
			input.providerOrganizationId,
		),
		getApiKeyAuthorityById(context.db, input.providerApiKeyId),
	]);
	if (!providerApp) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Provider app is not owned by provider organization",
		);
	}
	if (
		!providerApiKey ||
		providerApiKey.organizationId !== input.providerOrganizationId ||
		providerApiKey.status !== "active" ||
		providerApiKey.environment !== "live" ||
		(providerApiKey.expiresAt !== null &&
			providerApiKey.expiresAt !== undefined &&
			new Date(providerApiKey.expiresAt).getTime() <= Date.now()) ||
		!providerApiKey.scopes?.includes("embedded:session") ||
		providerApiKey.scopes.includes("*") ||
		providerApiKey.scopes.includes("platform:admin")
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Provider API key must be active, unexpired, live, provider-owned, and exactly eligible for embedded session exchange",
		);
	}
}

/** Internal orchestration; callers establish either platform or protected provider authority. */
export async function provisionInstallation(
	context: BaseContext,
	input: ProvisionInstallationInput,
	providerAuthorized = false,
) {
	await validateProviderInstallationIdentity(context, input);
	let resources;
	if (input.customer) {
		const existing = await getProviderInstallation(context.db, input);
		if (existing) {
			const { ensureProviderInstallationGateway } =
				await import("../../../services/provider-installation-gateway");
			await ensureProviderInstallationGateway(context, existing);
			return existing;
		}
		const { ensureProviderCustomer, ensureProviderCustomerForProvider } =
			await import("../../../services/provider-customer-provisioning");
		resources = await (
			providerAuthorized
				? ensureProviderCustomerForProvider
				: ensureProviderCustomer
		)(context, {
			...input,
			customer: input.customer,
		});
	} else {
		resources = {
			customerOrganizationId: input.customerOrganizationId!,
			primaryWorkspaceId: input.primaryWorkspaceId!,
			primaryTediId: input.primaryTediId!,
		};
	}
	const [customerOrganization, workspace, tedi] = await Promise.all([
		getOrganizationById(context.db, resources.customerOrganizationId),
		getOsWorkspace(context.db, {
			organizationId: resources.customerOrganizationId,
			workspaceId: resources.primaryWorkspaceId,
		}),
		getTediByIdForOrganization(
			context.db,
			resources.primaryTediId,
			resources.customerOrganizationId,
		),
	]);

	if (!customerOrganization) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Customer organization does not exist",
		);
	}
	if (!workspace || workspace.status !== "active") {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Primary workspace is not active in customer organization",
		);
	}
	if (!tedi || tedi.status !== "active" || tedi.retiredAt) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Primary Tedi is not active in customer organization",
		);
	}

	const installation = await (
		input.customer
			? createProviderInstallationIfAbsent
			: provisionProviderInstallation
	)(context.db, {
		id: crypto.randomUUID(),
		...input,
		...resources,
		provisionedBy: principalLabel(context),
		provenance: input.provenance ?? null,
	});
	const { ensureProviderInstallationGateway } =
		await import("../../../services/provider-installation-gateway");
	await ensureProviderInstallationGateway(context, installation);
	return installation;
}

function principalLabel(context: {
	user?: { sub?: string };
	apiKey?: { id: string };
	authType?: string;
}): string {
	if (context.user?.sub) return `user:${context.user.sub}`;
	if (context.apiKey?.id) return `api_key:${context.apiKey.id}`;
	return `principal:${context.authType ?? "unknown"}`;
}
