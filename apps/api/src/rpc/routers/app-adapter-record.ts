import {
	type AdapterType,
	AdapterTypeSchema,
} from "@tedix/api-contract/schemas/adapters";
import { getAdapterByIdForApp } from "@tedix/db/queries/adapters";
import type { AppAdapter } from "@tedix/db/schema/adapters";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

export async function requireAdapterForApp(
	db: BaseContext["db"],
	appId: string,
	adapterId: string,
) {
	const adapter = await getAdapterByIdForApp(db, adapterId, appId);
	if (!adapter) {
		throw createError(ErrorCodes.NOT_FOUND, "Adapter not found");
	}
	return adapter;
}

export function normalizeAdapterType(adapterType: string): AdapterType {
	const parsed = AdapterTypeSchema.safeParse(adapterType);
	if (!parsed.success) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			`Invalid adapter type in storage: ${adapterType}`,
		);
	}
	return parsed.data;
}

export function toAdapterSummary(adapter: AppAdapter) {
	return {
		id: adapter.id,
		appId: adapter.appId,
		name: adapter.name,
		displayName: adapter.displayName,
		adapterType: normalizeAdapterType(adapter.adapterType),
		enabled: adapter.enabled === null ? null : Boolean(adapter.enabled),
		priority: adapter.priority,
		createdAt: adapter.createdAt,
		updatedAt: adapter.updatedAt,
	};
}

export function toAdapterDetails(adapter: AppAdapter) {
	return {
		...toAdapterSummary(adapter),
		config: adapter.config,
		fieldMappings: adapter.fieldMappings,
		verticals: adapter.verticals,
	};
}
