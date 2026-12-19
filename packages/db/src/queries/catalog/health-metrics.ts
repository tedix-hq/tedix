/**
 * App Catalog Queries — MCP scan result shape.
 */

import type {
	ToolExecutionTaskSupport,
	ToolIcon,
} from "@tedix/api-contract/schemas/tools";
import type { HealthStatus } from "../../schema/catalog";
import type { ErrorClass, TransportType } from "../../schema/catalog-sync";

/**
 * MCP scan result from MCP Scan Agent
 * Contains health status and server metadata discovered during the scan
 */
export interface McpScanResult {
	status: HealthStatus;
	connectTimeMs?: number;
	totalTimeMs?: number;
	transportUsed?: TransportType;
	authState?: "none" | "required" | "failed";
	serverName?: string;
	serverVersion?: string;
	capabilities?: Record<string, unknown>;
	instructions?: string;
	toolCount?: number;
	resourceCount?: number;
	promptCount?: number;
	resourceTemplateCount?: number;
	errorMessage?: string;
	errorClass?: ErrorClass;
	checkedAt: string;
	tools?: Array<{
		name: string;
		title?: string;
		description?: string;
		inputSchema?: Record<string, unknown>;
		outputSchema?: Record<string, unknown>;
		icons?: ToolIcon[];
		execution?: {
			taskSupport?: ToolExecutionTaskSupport;
		};
		_meta?: Record<string, unknown>;
		annotations?: {
			readOnlyHint?: boolean;
			destructiveHint?: boolean;
			openWorldHint?: boolean;
			idempotentHint?: boolean;
		};
	}>;
	resources?: Array<{
		uri: string;
		name?: string;
		title?: string;
		description?: string;
		mimeType?: string;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: { audience?: string[]; priority?: number };
		_meta?: Record<string, unknown>;
	}>;
	resourceTemplates?: Array<{
		name: string;
		title?: string;
		uriTemplate: string;
		description?: string;
		mimeType?: string;
		icons?: Array<{
			src: string;
			mimeType?: string;
			sizes?: string[];
			theme?: "light" | "dark";
		}>;
		annotations?: { audience?: string[]; priority?: number };
		_meta?: Record<string, unknown>;
	}>;
	prompts?: Array<{
		name: string;
		description?: string;
		arguments?: Array<{
			name: string;
			description?: string;
			required?: boolean;
		}>;
	}>;
	// MCP protocol feature tracking
	protocolVersion?: string;
	supportsResources?: boolean;
	supportsPrompts?: boolean;
	supportsSampling?: boolean;
	supportsRoots?: boolean;
}
