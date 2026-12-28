import { validateBindings } from "@tedix/api-contract/schemas/adapter-bindings";
import {
	deleteAdapter,
	getAdapterByIdForApp,
	toggleAdapterEnabled,
} from "@tedix/db/queries/adapters";
import { listBindingsForApp } from "@tedix/db/queries/app-adapter-secret-bindings/reads";
import { requireAppForOrg } from "../app-scope";
import { withOrg } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { manageAppAdaptersOs } from "./app-adapter-procedures";
import {
	normalizeAdapterType,
	requireAdapterForApp,
	toAdapterDetails,
} from "./app-adapter-record";

export const deleteAppAdapter = manageAppAdaptersOs.delete
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, adapterId } = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const adapter = await requireAdapterForApp(db, appId, adapterId);

		await deleteAdapter(db, adapterId);

		console.log(`[Delete] Removed adapter: ${adapter.name} (${adapterId})`);

		return {
			success: true as const,
			message: `Adapter "${adapter.name}" deleted successfully`,
		};
	});

export const enableAppAdapter = manageAppAdaptersOs.enable
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, adapterId } = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const adapter = await requireAdapterForApp(db, appId, adapterId);

		// Validate required bindings before enabling
		const bindings = await listBindingsForApp(db, {
			organizationId: orgId,
			appId,
			adapterId,
		});
		const bindingsMap: Record<string, string | undefined> = {};
		for (const binding of bindings) {
			bindingsMap[binding.configPath] = "bound"; // Placeholder - binding exists
		}

		const validationResult = validateBindings(
			normalizeAdapterType(adapter.adapterType),
			bindingsMap,
			{ includeWarnings: false },
		);

		if (!validationResult.valid) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Cannot enable adapter: missing required bindings: ${validationResult.missing.join(", ")}`,
			);
		}

		await toggleAdapterEnabled(db, adapterId, true);

		console.log(`[Enable] Enabled adapter: ${adapter.name} (${adapterId})`);

		const updatedAdapter = await getAdapterByIdForApp(db, adapterId, appId);

		if (!updatedAdapter) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to enable adapter",
			);
		}

		return toAdapterDetails(updatedAdapter);
	});

export const disableAppAdapter = manageAppAdaptersOs.disable
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, adapterId } = input;

		const orgId = context.organizationId;
		await requireAppForOrg(db, orgId, appId);

		const adapter = await requireAdapterForApp(db, appId, adapterId);

		await toggleAdapterEnabled(db, adapterId, false);

		console.log(`[Disable] Disabled adapter: ${adapter.name} (${adapterId})`);

		const updatedAdapter = await getAdapterByIdForApp(db, adapterId, appId);

		if (!updatedAdapter) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to disable adapter",
			);
		}

		return toAdapterDetails(updatedAdapter);
	});
