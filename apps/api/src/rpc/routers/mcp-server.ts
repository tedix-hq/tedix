/**
 * oRPC MCP Server Router
 * Manages Descope Agentic Identity Hub MCP Server registration and scope sync.
 *
 * Source of truth split:
 * - Descope = MCP auth server identity / discovery
 * - D1 mcpConfig = sync strategy, scope config, and Tedix platform policy
 * - This router = bridge + status reporting only
 */

import {
	adoptResourceProcedure,
	getStatusProcedure,
	mcpServerOs,
	registerProcedure,
	syncScopesProcedure,
} from "./mcp-server-procedures";
import { previewToolScopesProcedure } from "./mcp-server-scopes";

export const mcpServerContractRouter = mcpServerOs.router({
	register: registerProcedure,
	adoptResource: adoptResourceProcedure,
	syncScopes: syncScopesProcedure,
	getStatus: getStatusProcedure,
	previewToolScopes: previewToolScopesProcedure,
});
