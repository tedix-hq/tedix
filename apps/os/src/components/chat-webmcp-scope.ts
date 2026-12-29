import type { QueryClient } from "@tanstack/react-query";
import { installWebMcpTelemetry } from "@/lib/webmcp/telemetry-client";
import { createChatWebMcpDepsLoader } from "./chat-webmcp-deps";
import { buildChatWebMcpTools } from "./chat-webmcp-tools";

// The observer must exist before the first tool can run.
installWebMcpTelemetry();

export const chatWebMcpTools = (queryClient: QueryClient) =>
	buildChatWebMcpTools(createChatWebMcpDepsLoader(queryClient));
