import { type BaseContext } from "../../orpc";
import {
	createConnectionProviderOwnership,
	pinConnectionProviderIssuer,
	recordConnectionProviderRegistration,
} from "@tedix/db/queries/connection-providers";
import { requireOrgId } from "../../org-scope";
import { type ConnectionProviderDcrExceptionRecord } from "@tedix/api-contract/schemas/connection-provider-config";
import { type DiscoveredMcpProvider } from "./provider-create-discover";

export async function recordProviderOwnership(
	context: BaseContext,
	result: {
		id: string;
		status: "created" | "updated";
	},
) {
	if (result.status === "created")
		await createConnectionProviderOwnership(context.db, {
			appId: result.id,
			organizationId: requireOrgId(context),
		});
}

// Persisted only on the non-dry-run success paths, after Descope
// provisioning succeeds — a failed provision leaves no pin behind.
export function persistProviderIssuerPin(
	context: BaseContext,
	input: {
		providerId: string;
		discovered: DiscoveredMcpProvider;
		name: string;
		description: string | undefined;
		logo: string | undefined;
	},
) {
	return pinConnectionProviderIssuer(context.db, {
		id: input.providerId,
		issuer: input.discovered.discovery.authorizationServer,
		authorizationResponseIssSupported:
			input.discovered.discovery.authorizationResponseIssParameterSupported,
		name: input.name,
		description: input.description ?? null,
		icon: input.logo ?? null,
	});
}

export async function installStoredProvider(
	context: BaseContext,
	input: {
		providerId: string;
		result: {
			id: string;
			status: "created" | "updated";
		};
		discovered: DiscoveredMcpProvider;
		provenance: "cimd" | "dcr_managed" | "dcr_direct";
		dcrException: ConnectionProviderDcrExceptionRecord | null;
		name: string;
		description: string | undefined;
		logo: string | undefined;
	},
) {
	const { providerId, result, name, description, logo } = input;
	console.log(
		`[Connections] ${result.status} MCP-derived provider: appId=${result.id} name=${name}`,
	);
	await recordProviderOwnership(context, result);
	await persistProviderIssuerPin(context, {
		providerId,
		discovered: input.discovered,
		name,
		description,
		logo,
	});
	await recordConnectionProviderRegistration(context.db, {
		id: providerId,
		provenance: input.provenance,
		dcrException: input.dcrException,
		name,
		description: description ?? null,
		icon: logo ?? null,
	});
}
