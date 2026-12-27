import type { CreateBaseAppFromCatalogInput } from "@tedix/api-contract/schemas/catalog-app-lifecycle";
import {
	CreateBaseAppFromCatalogError,
	createBaseAppFromCatalog,
} from "@tedix/db/queries/catalog/create-base-app";
import { refreshCatalogShadowedVariantsForApps } from "@tedix/db/queries/catalog/vendor-shadow-refresh";
import { ensurePendingToolReviewApprovals } from "../../../services/tool-review-approvals";
import { ErrorCodes, createError } from "../../orpc";

export async function createBaseAppOrRefuse(
	...args: Parameters<typeof createBaseAppFromCatalog>
) {
	try {
		return await createBaseAppFromCatalog(...args);
	} catch (error) {
		if (error instanceof CreateBaseAppFromCatalogError)
			throw createError(ErrorCodes[error.code], error.message);
		throw error;
	}
}

export async function createCatalogBaseAppWithReview(
	db: Parameters<typeof createBaseAppFromCatalog>[0],
	input: CreateBaseAppFromCatalogInput,
) {
	const result = await createBaseAppOrRefuse(db, input);
	if (!input.dryRun) {
		// The app can be added now, so hide the vendor's cards that cannot.
		await refreshCatalogShadowedVariantsForApps(db, [input.catalogAppId]);
		await ensurePendingToolReviewApprovals(db, {
			organizationId: result.app.organizationId,
			appId: result.app.id,
			appName: result.app.name,
		});
	}
	return {
		app: {
			id: result.app.id,
			slug: result.app.slug,
			name: result.app.name,
			organizationId: result.app.organizationId,
		},
		created: result.created,
		adopted: result.adoptedOrphan,
		previousCatalogAppId: result.previousCatalogAppId,
		movedInstalls: result.movedInstalls,
		sync: result.sync,
	};
}
