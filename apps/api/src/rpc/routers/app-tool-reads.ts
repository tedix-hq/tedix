import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { AppScanFailureSchema } from "@tedix/api-contract/schemas/app-tools";
import { getCatalogScanFailure } from "@tedix/db/queries/catalog/catalog-health-apps";
import { getPendingToolReviewApprovalId } from "@tedix/db/queries/tool-review-approvals";
import {
	listPendingToolReviewsForApp,
	listToolsPage,
} from "@tedix/db/queries/tools/app-tools";
import type { ToolReviewSnapshot } from "@tedix/db/schema/tools";
import { AUTHZ } from "../orpc-authorization";
import {
	mapToolToSchema,
	readMcpConfig,
	requireAppContext,
	requireToolForApp,
} from "./app-tool-mapping";
import { authedAppToolsOs } from "./app-tool-procedures";
import { resolveScopeMetadata } from "./app-tool-scopes";

/**
 * List all tools for an app
 * GET /apps/{appId}/tools
 */
export const listAppTools = authedAppToolsOs.list
	.use(AUTHZ.toolsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, limit, offset, query } = input;

		// `requireAppContext` already loads the app row for the ownership check and
		// this handler used to discard it. Reusing it makes the scope derivation
		// cost zero extra D1 queries.
		const { app } = await requireAppContext(db, context, appId);
		const mcpConfig = readMcpConfig(app);

		const page = await listToolsPage(db, appId, { limit, offset, query });

		return {
			data: page.rows.map((tool) => ({
				...mapToolToSchema(tool),
				...resolveScopeMetadata(tool, mcpConfig),
			})),
			pagination: {
				limit,
				offset,
				total: page.total,
				hasMore: offset + limit < page.total,
			},
			inventoryTotal: page.inventoryTotal,
		};
	});

/**
 * Get a specific tool by ID
 * GET /apps/{appId}/tools/{toolId}
 */
export const getAppTool = authedAppToolsOs.get
	.use(AUTHZ.toolsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, toolId } = input;

		// Same free app row as the list path — requireToolForApp already loads it.
		const { app, tool } = await requireToolForApp(db, context, appId, toolId);

		return {
			...mapToolToSchema(tool),
			...resolveScopeMetadata(tool, readMcpConfig(app)),
		};
	});

/** Held changes shown on the Tools tab; the approval card carries the rest. */
const PENDING_REVIEW_DISPLAY_LIMIT = 50;

/**
 * Held upstream tool changes with their before and after definitions.
 * GET /apps/{appId}/tools/reviews/pending
 *
 * Gated like a tool write: the diff shows what an upstream server proposes
 * before an owner accepts it, so read-only members do not receive it.
 */
export const listPendingAppToolReviews = authedAppToolsOs.listPendingReviews
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { orgId, app } = await requireAppContext(db, context, input.appId);
		const [rows, approvalId, failure] = await Promise.all([
			listPendingToolReviewsForApp(db, input.appId, {
				limit: PENDING_REVIEW_DISPLAY_LIMIT + 1,
			}),
			getPendingToolReviewApprovalId(db, {
				organizationId: orgId,
				appId: input.appId,
			}),
			app.catalogAppId ? getCatalogScanFailure(db, app.catalogAppId) : null,
		]);
		const reviews = rows.flatMap((row) =>
			row.diff
				? [
						{
							rowId: row.rowId,
							toolId: row.toolId,
							source: row.diff.source,
							before: row.diff.before ? reviewSnapshot(row.diff.before) : null,
							after: reviewSnapshot(row.diff.after),
						},
					]
				: [],
		);
		const reason = AppScanFailureSchema.safeParse(failure);
		return {
			...(reason.success && { scanFailure: reason.data }),
			approvalId: reviews.length ? approvalId : null,
			reviews: reviews.slice(0, PENDING_REVIEW_DISPLAY_LIMIT),
			hasMore: rows.length > PENDING_REVIEW_DISPLAY_LIMIT,
		};
	});

function reviewSnapshot(snapshot: ToolReviewSnapshot) {
	return {
		description: snapshot.description,
		inputSchema: (snapshot.inputSchema ?? null) as Record<
			string,
			JsonValue
		> | null,
	};
}
