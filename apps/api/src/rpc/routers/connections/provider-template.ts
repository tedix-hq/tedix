import type { ConnectionProviderTemplate } from "@tedix/api-contract/schemas/connection-provider-templates";
import {
	getConnectionProviderByDescopeAppId,
	getConnectionProviderById,
} from "@tedix/db/queries/connection-providers";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";

export async function resolveConnectionProviderTemplate(input: {
	db: BaseContext["db"];
	providerId: string;
	baseProviderId?: string;
}): Promise<ConnectionProviderTemplate | undefined> {
	if (input.baseProviderId) {
		const baseProvider =
			(await getConnectionProviderById(input.db, input.baseProviderId)) ??
			(await getConnectionProviderByDescopeAppId(
				input.db,
				input.baseProviderId,
			));
		if (!baseProvider) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Unknown baseProviderId "${input.baseProviderId}"`,
			);
		}
		return baseProvider;
	}
	return (
		(await getConnectionProviderById(input.db, input.providerId)) ??
		(await getConnectionProviderByDescopeAppId(input.db, input.providerId))
	);
}
