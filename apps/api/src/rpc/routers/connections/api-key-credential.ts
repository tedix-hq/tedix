import {
	applyConnectionCredentialTemplate,
	getConnectionProviderByDescopeAppId,
} from "@tedix/db/queries/connection-providers";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { collectReferencedProviders } from "./provider-references";

export async function composeApiKeyCredential(input: {
	db: BaseContext["db"];
	organizationId?: string;
	providerId: string;
	apiKey?: string;
	credentialFields?: Record<string, string>;
	env: CloudflareEnv;
}): Promise<string> {
	const provider = await getConnectionProviderByDescopeAppId(
		input.db,
		input.providerId,
	);
	const profile =
		provider?.credentialProfile ??
		(input.organizationId
			? (
					await collectReferencedProviders(input.db, input.organizationId, {
						includeToolReferences: false,
					})
				).credentialProfiles.get(input.providerId)
			: undefined);
	const fields = Object.fromEntries(
		Object.entries(input.credentialFields ?? {}).map(([key, value]) => [
			key,
			value.trim(),
		]),
	);
	if (profile?.inputFields) {
		for (const field of profile.inputFields) {
			if (field.defaultValue && !fields[field.name]) {
				fields[field.name] = field.defaultValue;
			}
			if (field.required !== false && !fields[field.name]) {
				if (input.apiKey?.trim() && profile.tokenTemplate === "{apiKey}") {
					continue;
				}
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Missing required credential field "${field.label}" for ${input.providerId}`,
				);
			}
		}
	}
	if (profile?.tokenTemplate && Object.keys(fields).length > 0) {
		try {
			return applyConnectionCredentialTemplate(profile.tokenTemplate, fields);
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				error instanceof Error ? error.message : "Invalid credential fields",
			);
		}
	}
	const apiKey = input.apiKey?.trim();
	if (apiKey) return apiKey;
	throw createError(ErrorCodes.BAD_REQUEST, "API key credential is required");
}
