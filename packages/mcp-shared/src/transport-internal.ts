import type {
	JSONRPCMessage,
	JSONRPCRequest,
	MessageExtraInfo,
} from "@modelcontextprotocol/server";
import type { CorsOptions } from "./transport-protocol";
import type {
	McpCompletionHandler,
	McpDiscoverOptions,
	McpDirectoryReadHandler,
	McpResultCacheHint,
	McpResultTransform,
} from "./transport-options";
import type { McpTaskHandlers } from "./tasks";

export type PendingExchangeFirstEvent =
	| "notification"
	| "response"
	| "cancelled";

export interface PendingExchange {
	request: JSONRPCRequest;
	disconnect: AbortController;
	removeAbortListener: () => void;
	resolveFirst: (event: PendingExchangeFirstEvent) => void;
	firstSettled: boolean;
	notifications: JSONRPCMessage[];
	response?: JSONRPCMessage;
	controller?: ReadableStreamDefaultController<Uint8Array>;
	unanswered?: ReturnType<typeof setTimeout>;
}

export interface StatelessMcpTransportContext {
	cors: CorsOptions | undefined;
	cacheHints: Record<string, McpResultCacheHint>;
	unansweredTimeoutMs: number;
	toolResponseTimeoutMs?: (
		toolName: string,
		args?: Record<string, unknown>,
	) => number | undefined;
	discover: McpDiscoverOptions | undefined;
	resultTransform: McpResultTransform | undefined;
	taskHandlers: McpTaskHandlers | undefined;
	completionHandler: McpCompletionHandler | undefined;
	directoryReadHandler: McpDirectoryReadHandler | undefined;
	requiredClientExtensions: string[];
	toolSchemaLookup:
		| ((toolName: string) => Record<string, unknown> | undefined)
		| undefined;
	pending: Map<string | number, PendingExchange>;
	onmessage?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;
	close(): Promise<void>;
	supportedVersions(): string[];
	discoveryCapabilities(): Record<string, unknown>;
}
