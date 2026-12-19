import { validateBindings } from "@tedix/api-contract/schemas/adapter-bindings";
import type { AdapterType } from "@tedix/api-contract/schemas/adapters";
import { upsertAdapter } from "@tedix/db/queries/adapters";
import type { AdapterConfig } from "@tedix/db/schema/adapters";
import { validateAdapterConfig } from "../../services/mcp-config-validation";
import { requireAppForOrg } from "../app-scope";
import { withOrg } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { assertAdapterGatewayOrganization } from "./app-adapter-gateway-org";
import { manageAppAdaptersOs } from "./app-adapter-procedures";
import {
	normalizeAdapterType,
	requireAdapterForApp,
	toAdapterDetails,
} from "./app-adapter-record";

export const createAppAdapter = manageAppAdaptersOs.create
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			appId,
			name,
			displayName,
			adapterType,
			config,
			fieldMappings,
			verticals,
			enabled,
			priority,
		} = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		console.log(`[Create] Creating adapter: ${name} for app ${appId}`);

		const validation = validateAdapterConfig(adapterType, config);
		if (!validation.valid) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Invalid adapter config: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
			);
		}

		assertAdapterGatewayOrganization(context, orgId, config);

		const adapter = await upsertAdapter(db, {
			appId,
			name,
			displayName: displayName ?? null,
			adapterType,
			config: (config ?? null) as AdapterConfig | null,
			fieldMappings: fieldMappings ?? null,
			verticals: verticals ?? null,
			enabled: enabled ?? true,
			priority: priority ?? 0,
		});

		console.log(`[Create] Created adapter: ${adapter.name} (${adapter.id})`);

		return toAdapterDetails(adapter);
	});

export const updateAppAdapter = manageAppAdaptersOs.update
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			appId,
			adapterId,
			name,
			displayName,
			adapterType,
			config,
			fieldMappings,
			verticals,
			enabled,
			priority,
		} = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const existingAdapter = await requireAdapterForApp(db, appId, adapterId);

		console.log(`[Update] Updating adapter: ${adapterId}`);

		// Build update payload with only provided fields
		const updatePayload: Partial<{
			name: string;
			displayName: string | null;
			adapterType: AdapterType;
			config: unknown;
			fieldMappings: Record<string, string> | null;
			verticals: string[] | null;
			enabled: boolean;
			priority: number;
		}> = {};

		if (name !== undefined) updatePayload.name = name;
		if (displayName !== undefined) updatePayload.displayName = displayName;
		if (adapterType !== undefined) updatePayload.adapterType = adapterType;
		if (config !== undefined) updatePayload.config = config;
		if (fieldMappings !== undefined)
			updatePayload.fieldMappings = fieldMappings;
		if (verticals !== undefined) updatePayload.verticals = verticals;
		if (enabled !== undefined) updatePayload.enabled = enabled;
		if (priority !== undefined) updatePayload.priority = priority;

		const nextAdapterType =
			updatePayload.adapterType ??
			normalizeAdapterType(existingAdapter.adapterType);
		const nextConfig = updatePayload.config ?? existingAdapter.config;

		const validation = validateAdapterConfig(nextAdapterType, nextConfig);
		if (!validation.valid) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Invalid adapter config: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
			);
		}

		assertAdapterGatewayOrganization(context, orgId, nextConfig);

		const adapter = await upsertAdapter(db, {
			id: adapterId,
			appId: existingAdapter.appId,
			name: updatePayload.name ?? existingAdapter.name,
			displayName: updatePayload.displayName ?? existingAdapter.displayName,
			adapterType: nextAdapterType,
			config: nextConfig,
			fieldMappings:
				updatePayload.fieldMappings ?? existingAdapter.fieldMappings,
			verticals: updatePayload.verticals ?? existingAdapter.verticals,
			enabled: updatePayload.enabled ?? existingAdapter.enabled,
			priority: updatePayload.priority ?? existingAdapter.priority,
		});

		console.log(`[Update] Updated adapter: ${adapter.name} (${adapterId})`);

		return toAdapterDetails(adapter);
	});

export const preflightAppAdapterConfig = manageAppAdaptersOs.preflight
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, adapterType, config, operation } = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const validation = validateAdapterConfig(adapterType, config);
		const requiredBindingsValidation = validateBindings(
			adapterType,
			{},
			{
				includeWarnings: false,
			},
		);

		return {
			valid: validation.valid,
			errors: validation.errors,
			warnings: validation.warnings,
			simulation: {
				operation,
				wouldPersist: validation.valid,
				requiresMcpRefresh: true as const,
				adapterType,
				requiredBindings: requiredBindingsValidation.missing,
			},
		};
	});
