import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import type { ResolveChatWebMcpDeps } from "./chat-webmcp-deps";
import { buildChatLookupTools } from "./chat-webmcp-lookups";
import { buildChatMessageTools } from "./chat-webmcp-messages";
import {
	buildChatRunStatusTool,
	buildRespondHomeApprovalTool,
} from "./chat-webmcp-runs";

export function buildChatWebMcpTools(
	resolveDeps: ResolveChatWebMcpDeps,
): WebMcpToolDef[] {
	return [
		buildRespondHomeApprovalTool(resolveDeps),
		...buildChatMessageTools(resolveDeps),
		buildChatRunStatusTool(resolveDeps),
		...buildChatLookupTools(resolveDeps),
	];
}
