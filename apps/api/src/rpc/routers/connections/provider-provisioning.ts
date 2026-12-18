import {
	type ConnectionCredentialProfile,
	type ConnectionProviderTemplate,
} from "@tedix/api-contract/schemas/connection-provider-templates";
import { ErrorCodes, createError } from "../../orpc";

export function buildProviderProvisioning(input: {
	providerId: string;
	baseProviderId?: string;
	connectionType: "oauth" | "api_key";
	connectionScope?: "tenant" | "user" | "hybrid";
	connectionScopes?: string[];
	providerTemplate?: ConnectionProviderTemplate;
	credentialProfile?: ConnectionCredentialProfile;
}) {
	const supportedScopes = input.providerTemplate?.supportedScopes ?? [
		"tenant",
		"user",
	];
	const recommendedScope =
		input.providerTemplate?.recommendedScope ??
		(input.connectionType === "api_key" ? "tenant" : "user");
	const connectionScope = input.connectionScope ?? recommendedScope;
	if (
		connectionScope === "hybrid" &&
		(!supportedScopes.includes("user") || !supportedScopes.includes("tenant"))
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Provider "${input.providerId}" does not support hybrid credentials`,
		);
	}
	if (
		connectionScope !== "hybrid" &&
		!supportedScopes.includes(connectionScope)
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Provider "${input.providerId}" does not support ${connectionScope}-scoped credentials`,
		);
	}
	const connectionScopes = input.connectionScopes?.length
		? input.connectionScopes
		: undefined;
	return {
		connectionProviderId: input.providerId,
		baseProviderId: input.providerTemplate?.id ?? input.baseProviderId ?? null,
		connectionType: input.connectionType,
		supportedScopes,
		recommendedScope,
		connectionScope,
		...(connectionScopes
			? {
					connectionScopes,
				}
			: {}),
		credentialProfile: input.credentialProfile ?? null,
		mcpConfig: {
			connectionProviderId: input.providerId,
			connectionScope,
			...(connectionScopes
				? {
						connectionScopes,
					}
				: {}),
		},
	};
}
