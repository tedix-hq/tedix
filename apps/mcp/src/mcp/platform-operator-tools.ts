import { WORKSPACE_TOOLS, BLUEPRINT_TOOLS } from "./platform-tools-workspaces";
import { GADGET_TOOLS } from "./platform-tools-gadgets";
import { EXECUTION_TOOLS, OUTPUT_TOOLS } from "./platform-tools-outputs";
import {
	EXTERNAL_AGENT_IDENTITY_TOOLS,
	CATALOG_TOOLS,
} from "./platform-tools-catalog";
import { APP_AND_SITE_TOOLS } from "./platform-tools-apps";
import { AUTOMATION_TOOLS } from "./platform-tools-automation";

/**
 * Slug of the aggregator MCP surface that re-exports platform-operator tools
 * (the `tedix-unified` bundle resolved by `platform-operator-aggregation.ts`).
 *
 * not the D1 row owner: the actual `app_tools` rows for these tool ids are
 * persisted under the canonical `tedix` admin app, resolved by slug. See
 * the retired operator-annotation backfill (PLATFORM_OPERATOR_ROW_APP_SLUG)
 * and `apps/api/src/services/tool-schema-sync.ts` (TEDIX_ADMIN_APP_SLUG).
 */
export const PLATFORM_OPERATOR_APP_SLUG = "tedix-unified";

type OperatorToolKind = "read" | "write" | "destructive";

interface PlatformOperatorToolDefinition {
	toolId: string;
	endpoint: string;
	kind: OperatorToolKind;
	description?: string;
	widget?: PlatformOperatorWidgetDefinition;
}

interface PlatformOperatorWidgetDefinition {
	layoutId: string;
	description: string;
	layoutSpec: Record<string, unknown>;
}

export const PLATFORM_OPERATOR_TOOL_DEFINITIONS = [
	...WORKSPACE_TOOLS,
	...GADGET_TOOLS,
	...EXECUTION_TOOLS,
	...BLUEPRINT_TOOLS,
	...OUTPUT_TOOLS,
	...EXTERNAL_AGENT_IDENTITY_TOOLS,
	...CATALOG_TOOLS,
	...APP_AND_SITE_TOOLS,
	...AUTOMATION_TOOLS,
] as const satisfies readonly PlatformOperatorToolDefinition[];
