import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ } from "../../orpc-authorization";
import {
	getLatestToolTests,
	getToolTestStats,
	getToolTestsForApp,
	getToolsNeedingTest,
} from "@tedix/db/queries/catalog/tool-tests";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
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

		// If catalogAppId provided, get tests for that app
		// If toolName also provided, filter by tool name
		let tests: Awaited<ReturnType<typeof getToolTestsForApp>> = [];
		let total = 0;
		if (catalogAppId) {
			const allTests = await getToolTestsForApp(db, catalogAppId, {
				testType,
				successOnly,
				limit: 1000, // Get more for total count
			});

			// Filter by toolName if provided
			const filteredTests = toolName
				? allTests.filter((t) => t.toolName === toolName)
				: allTests;
			total = filteredTests.length;
			tests = filteredTests.slice(offset, offset + limit);
		} else {
			const latest = await getLatestToolTests(db, {
				testType,
				successOnly,
				toolName,
				limit,
				offset,
			});
			tests = latest.tests;
			total = latest.total;
		}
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

/**
 * Trigger tool test workflow
 * POST /catalog/test-tools
 */
export const triggerToolTestCatalog = fleetCatalogOs.triggerToolTest
	.use(AUTHZ.catalogWrite)
	.handler(async ({ input, context }) => {
		requireCatalogOperatorAccess(context);
		const { db, env } = context;
		const { limit, maxAgeHours, testType, timeout, appIds, toolNames } = input;

		// Get tools needing tests
		const toolsToTest = await getToolsNeedingTest(db, {
			limit,
			maxAgeHours,
			healthyAppsOnly: true,
			catalogAppIds: appIds,
			toolNames,
		});
		if (toolsToTest.length === 0) {
			return {
				success: true,
				toolsQueued: 0,
				workflowInstanceId: undefined,
				message: "No tools need testing at this time",
			};
		}

		// Trigger the Tool Test Workflow
		try {
			const workflow = (
				env as {
					TOOL_TEST_WORKFLOW?: Workflow;
				}
			).TOOL_TEST_WORKFLOW;
			if (!workflow) {
				console.warn("[Catalog] TOOL_TEST_WORKFLOW binding not available");
				return {
					success: true,
					toolsQueued: toolsToTest.length,
					workflowInstanceId: undefined,
					message: `${toolsToTest.length} tools need testing but workflow binding not available`,
				};
			}
			const instance = await workflow.create({
				params: {
					tools: toolsToTest.map((t) => ({
						catalogAppId: t.catalogAppId,
						toolName: t.toolName,
					})),
					testType,
					timeout,
				},
			});
			console.log(
				`[Catalog] Tool test workflow started: ${instance.id} for ${toolsToTest.length} tools`,
			);
			return {
				success: true,
				toolsQueued: toolsToTest.length,
				workflowInstanceId: instance.id,
				message: `Tool test workflow started for ${toolsToTest.length} tools (type: ${testType})`,
			};
		} catch (error) {
			console.error("[Catalog] Failed to start tool test workflow", {
				exception: safeExceptionTopology(error),
			});
			return {
				success: false,
				toolsQueued: 0,
				workflowInstanceId: undefined,
				message: `Failed to start tool test workflow: ${error instanceof Error ? error.message : "Unknown error"}`,
			};
		}
	});
