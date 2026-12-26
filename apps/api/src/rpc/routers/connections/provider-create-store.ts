import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { ORPCError } from "@orpc/server";
import {
	type ConnectionProviderDcrExceptionRecord,
	type CreateProviderFromMcpInput,
} from "@tedix/api-contract/schemas/connection-provider-config";
import {
	createConnectionProviderWithId,
	upsertConnectionProviderWithId,
} from "@tedix/auth/connection-providers";
import { registerDirectOAuthClient } from "./provider-create-register-client";
import { recordProviderOwnership } from "./provider-create-install";
import { isDescopeDcrRegistrationError } from "./provider-dcr";
import {
	type DiscoveredMcpProvider,
	type ProviderCreateTarget,
} from "./provider-mcp-discovery";
import { buildProviderProvisioning } from "./provider-provisioning";
import { forgetShownProviderApps } from "./saved-provider-apps";

type ProviderConfig = Parameters<typeof upsertConnectionProviderWithId>[1];

export function rethrowMcpProviderStorageError(error: unknown): never {
	if (error instanceof ORPCError) throw error;
	throw createError(
		ErrorCodes.BAD_GATEWAY,
		"Tedix could not save this MCP server in its credential store. Try again later.",
		error,
	);
}

async function storeProviderConfig(
	context: BaseContext,
	input: CreateProviderFromMcpInput,
	providerId: string,
	config: ProviderConfig,
) {
	const stored =
		(input.upsertExisting ?? true)
			? await upsertConnectionProviderWithId(providerId, config, context.env)
			: {
					...(await createConnectionProviderWithId(
						providerId,
						config,
						context.env,
					)),
					status: "created" as const,
				};
	await forgetShownProviderApps(context.env);
	return stored;
}

export async function createApiKeyProvider(
	context: BaseContext,
	input: CreateProviderFromMcpInput,
	target: ProviderCreateTarget,
) {
	const {
		providerId,
		name,
		baseConfig,
		providerTemplate,
		connectionType,
		connectionScopes,
	} = target;
	const credentialProfile = providerTemplate?.credentialProfile;
	const outputConfig = {
		id: providerId,
		type: "api_key" as const,
		...baseConfig,
		...(credentialProfile
			? {
					credentialProfile,
				}
			: {}),
	};
	const provisioning = buildProviderProvisioning({
		providerId,
		baseProviderId: input.baseProviderId,
		connectionType,
		connectionScope: input.connectionScope,
		connectionScopes,
		providerTemplate,
		credentialProfile,
	});
	if (input.dryRun ?? false) {
		return {
			dryRun: true,
			created: false,
			status: "dry_run" as const,
			appId: providerId,
			name,
			config: outputConfig,
			provisioning,
			discovery: null,
			warnings: [
				"API-key provider created only; upload the actual tenant or user credential with connections.storeApiKey so Descope Token Vault becomes the runtime source of truth.",
			],
		};
	}
	const result = await storeProviderConfig(
		context,
		input,
		providerId,
		outputConfig,
	).catch(rethrowMcpProviderStorageError);
	await recordProviderOwnership(context, result);
	console.log(
		`[Connections] ${result.status} API-key MCP provider: appId=${result.id} name=${name}`,
	);
	return {
		dryRun: false,
		created: result.status === "created",
		status: result.status,
		appId: result.id,
		name,
		config: outputConfig,
		provisioning,
		discovery: null,
		warnings: [
			"API-key provider created only; upload the actual tenant or user credential with connections.storeApiKey so Descope Token Vault becomes the runtime source of truth.",
		],
	};
}

export async function storeOAuthProvider<
	TConfig extends ProviderConfig & { clientSecret?: string },
>(
	context: BaseContext,
	input: CreateProviderFromMcpInput,
	options: {
		providerId: string;
		name: string;
		discovered: DiscoveredMcpProvider;
		outputConfig: TConfig;
		dcrException: ConnectionProviderDcrExceptionRecord | null;
	},
) {
	const { providerId, name, discovered, outputConfig, dcrException } = options;
	const staticOAuthClientPolicy = input.staticOAuthClientPolicy ?? "preserve";
	let provenance: "cimd" | "dcr_managed" | "dcr_direct" = dcrException
		? "dcr_managed"
		: "cimd";
	let effectiveOutputConfig: Omit<TConfig, "clientSecret"> | TConfig =
		outputConfig;
	let result: {
		id: string;
		status: "created" | "updated";
	};
	if (staticOAuthClientPolicy === "re_register_static") {
		if (!discovered.config.useDcr || !discovered.config.dcrUrl) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Provider ${providerId} does not advertise Dynamic Client Registration, so Tedix cannot re-register its OAuth client`,
			);
		}
		const { replacementConfig, redactedConfig } =
			await registerDirectOAuthClient({
				dcrUrl: discovered.config.dcrUrl,
				name,
				discovered,
				outputConfig,
			});
		provenance = "dcr_direct";
		result = await storeProviderConfig(
			context,
			input,
			providerId,
			replacementConfig,
		);
		effectiveOutputConfig = redactedConfig;
		discovered.warnings.push(
			"Tedix intentionally re-registered the upstream OAuth client with the canonical custom-domain callback and stored the replacement client without exposing its secret.",
		);
	} else {
		try {
			result = await storeProviderConfig(
				context,
				input,
				providerId,
				outputConfig,
			);
		} catch (error) {
			if (
				!isDescopeDcrRegistrationError(error) ||
				!discovered.config.useDcr ||
				!discovered.config.dcrUrl
			) {
				throw error;
			}
			if (staticOAuthClientPolicy === "migrate_to_dcr") {
				throw createError(
					ErrorCodes.BAD_GATEWAY,
					`Descope DCR migration failed for ${providerId}; existing static OAuth client was left unchanged: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const { replacementConfig, redactedConfig } =
				await registerDirectOAuthClient({
					dcrUrl: discovered.config.dcrUrl,
					name,
					discovered,
					outputConfig,
				});
			provenance = "dcr_direct";
			result = await storeProviderConfig(
				context,
				input,
				providerId,
				replacementConfig,
			);
			effectiveOutputConfig = redactedConfig;
			discovered.warnings.push(
				"Descope DCR failed for this MCP server, so Tedix registered the upstream OAuth client directly and stored the resulting client in Descope without exposing the client secret.",
			);
		}
	}
	return { result, provenance, effectiveOutputConfig };
}
