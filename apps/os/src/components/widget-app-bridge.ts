import { isCallToolResult } from "@modelcontextprotocol/client";
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type {
	McpUiHostContext,
	McpUiResourcePermissions,
	McpUiUpdateModelContextRequest,
} from "@modelcontextprotocol/ext-apps";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readWidgetProxyResponse } from "./widget-proxy-response";

export type WidgetModelContextUpdate = McpUiUpdateModelContextRequest["params"];
type WidgetToolResult = Parameters<AppBridge["sendToolResult"]>[0];

export function toWidgetToolResult(
	value: unknown,
): WidgetToolResult | undefined {
	if (!isRecord(value)) return undefined;
	if (
		!Object.hasOwn(value, "structuredContent") &&
		!Array.isArray(value.content)
	)
		return { content: [], structuredContent: value };
	// Tools may leave out `content` when they answer with structured data only.
	const result = { content: [], ...value };
	return isCallToolResult(result) ? result : undefined;
}

/** Relay guest tool calls through the governed same-origin proxy. */
export async function callWidgetTool(
	appSlug: string,
	params: Parameters<NonNullable<AppBridge["oncalltool"]>>[0],
	signal: AbortSignal,
): Promise<WidgetToolResult> {
	const response = await fetch("/widgets/mcp", {
		method: "POST",
		signal,
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ app: appSlug, method: "tools/call", params }),
	});
	const result = toWidgetToolResult(await readWidgetProxyResponse(response));
	if (!result)
		throw new Error("The tool sent an answer this view cannot read.");
	return result;
}

export function createWidgetAppBridge(
	handleCallTool: NonNullable<AppBridge["oncalltool"]>,
	handleUpdateModelContext: NonNullable<AppBridge["onupdatemodelcontext"]>,
	hostContext: McpUiHostContext,
	permissions?: McpUiResourcePermissions,
	handleMessage?: NonNullable<AppBridge["onmessage"]>,
): AppBridge {
	const bridge = new AppBridge(
		null,
		{ name: "Tedix OS", version: "1.0.0" },
		{
			openLinks: {},
			...(handleMessage ? { message: { text: {} } } : {}),
			serverTools: {},
			updateModelContext: { text: {} },
			...(permissions && Object.keys(permissions).length > 0
				? { sandbox: { permissions } }
				: {}),
		},
		{ hostContext },
	);
	bridge.onopenlink = async ({ url }) => {
		let target: URL;
		try {
			target = new URL(url);
		} catch {
			return { isError: true };
		}
		if (
			!["https:", "http:"].includes(target.protocol) ||
			target.username ||
			target.password
		)
			return { isError: true };
		window.open(target.href, "_blank", "noopener,noreferrer");
		return {};
	};
	bridge.oncalltool = handleCallTool;
	bridge.onupdatemodelcontext = handleUpdateModelContext;
	if (handleMessage) bridge.onmessage = handleMessage;
	return bridge;
}
