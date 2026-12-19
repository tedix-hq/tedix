import type { ToolTestTarget } from "./tool-test-batching";

export type ToolTestType = "programmatic" | "ai_eval";

export interface McpToolTestWorkflowParams {
	/** Exact tools selected by an operator-triggered run. */
	tools?: ToolTestTarget[];
	/** Max tools to test in this run (default: 50) */
	limit?: number;
	/** Max age in hours before re-testing (default: 24) */
	maxAgeHours?: number;
	/** Timeout per tool test in ms (default: 15000) */
	timeout?: number;
	/** Test type: programmatic (free) or ai_eval (uses the platform organization's Providers) */
	testType?: ToolTestType;
	/** Only test tools from healthy apps */
	healthyAppsOnly?: boolean;
}
