import { AUTHZ } from "../../orpc-authorization";
import {
	getLatestToolTests,
	getToolTestStats,
	getToolTestsForApp,
} from "@tedix/db/queries/catalog/tool-tests";
import { fleetCatalogOs } from "./policy-quality";

// =============================================================================
// TOOL TESTING PROCEDURE IMPLEMENTATIONS
// =============================================================================

/**
 * Get tool test statistics
 * GET /catalog/tool-test-stats
 */
export const getToolTestStatsCatalog = fleetCatalogOs.getToolTestStats
	.use(AUTHZ.appsRead)
	.handler(async ({ context }) => {
		const { db } = context;
		return getToolTestStats(db);
	});

/**
 * Get tool test history with filtering
 * GET /catalog/tool-tests
 */
export const getToolTestsCatalog = fleetCatalogOs.getToolTests
	.use(AUTHZ.appsRead)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			catalogAppId,
			toolName,
			testType,
			successOnly,
			limit = 50,
			offset = 0,
		} = input;

		const { tests, total } = catalogAppId
			? await getToolTestsForApp(db, catalogAppId, {
					testType,
					successOnly,
					toolName,
					limit,
					offset,
				})
			: await getLatestToolTests(db, {
					testType,
					successOnly,
					toolName,
					limit,
					offset,
				});
		return {
			tests: tests.map((test) => ({
				id: test.id,
				catalogAppId: test.catalogAppId,
				toolName: test.toolName,
				testedAt: test.testedAt,
				testType: test.testType as "programmatic" | "ai_eval",
				inputSource: test.inputSource as
					| "schema_generated"
					| "ai_generated"
					| "manual",
				success: test.success,
				latencyMs: test.latencyMs,
				errorMessage: test.errorMessage,
				errorClass: test.errorClass as
					| "validation"
					| "timeout"
					| "auth"
					| "server_error"
					| "unknown"
					| null,
				inputUsed: test.inputUsed as Record<string, unknown> | null,
				outputReceived: test.outputReceived as unknown,
				outputValid: test.outputValid,
				aiModel: test.aiModel,
				aiPromptUsed: test.aiPromptUsed,
				aiToolSelectionCorrect: test.aiToolSelectionCorrect,
				aiOutputQualityScore: test.aiOutputQualityScore,
				aiTokensUsed: test.aiTokensUsed,
			})),
			total,
			pagination: {
				limit,
				offset,
				hasMore: offset + limit < total,
			},
		};
	});

/**
 * Trigger tool test workflow
 * POST /catalog/test-tools
 */
